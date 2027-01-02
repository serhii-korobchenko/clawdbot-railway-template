#!/usr/bin/env python3
"""Manage the two approved digest cron jobs without changing their payloads."""
from __future__ import annotations

import argparse
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Europe/Kyiv")
STATE = Path("/data/workspace/digests/schedule.json")
JOBS = {
    "cases": ("7c6c513a-9cfb-428d-970c-144c28c0589c", "OpenClaw Automation Cases", 7),
    "science": ("002c689b-6e61-486d-a38d-2a1f626c5753", "Daily Science Publications Digest", 9),
}
TOPIC_CHAT = "-1003804919781"
TOPICS = {"cases": "74", "science": "276"}
PERIODS = {"daily": 1, "3d": 3, "7d": 7, "off": None}
CUSTOM = {"3d", "7d"}
WINDOW = dt.timedelta(minutes=2)


class ScheduleError(RuntimeError):
    pass


def now_kyiv():
    return dt.datetime.now(TZ)


def slot(key, day):
    return dt.datetime.combine(day, dt.time(JOBS[key][2]), TZ)


def first_slot(key, now):
    today = slot(key, now.date())
    return now.date() if now < today else now.date() + dt.timedelta(days=1)


def in_window(key, now):
    today = slot(key, now.date())
    return today <= now < today + WINDOW


def due_on(record, day):
    if record["mode"] not in CUSTOM:
        return False
    anchor = dt.date.fromisoformat(record["anchor_date"])
    return day >= anchor and (day - anchor).days % PERIODS[record["mode"]] == 0


def next_slot(key, record, now):
    mode = record["mode"]
    if mode == "off":
        return None
    day = first_slot(key, now)
    if mode == "daily":
        return slot(key, day).isoformat()
    if in_window(key, now) and due_on(record, now.date()) and record.get("last_claim_date") != now.date().isoformat():
        day = now.date()
    for offset in range(8):
        candidate = day + dt.timedelta(days=offset)
        if due_on(record, candidate) and record.get("last_claim_date") != candidate.isoformat():
            return slot(key, candidate).isoformat()
    # A persisted anchor can be in the future (e.g. after a clock correction).
    anchor = dt.date.fromisoformat(record["anchor_date"])
    if anchor > day:
        return slot(key, anchor).isoformat()
    raise ScheduleError("Unable to compute next digest date")


def load_state(path):
    if not path.exists():
        return {"version": 1, "jobs": {}}
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("version") != 1 or not isinstance(data.get("jobs"), dict):
        raise ScheduleError("Invalid digest schedule state")
    for key, record in data["jobs"].items():
        if key not in JOBS or not isinstance(record, dict) or record.get("mode") not in PERIODS:
            raise ScheduleError("Invalid digest schedule record")
        if record["mode"] in CUSTOM:
            dt.date.fromisoformat(record["anchor_date"])
        if record.get("last_claim_date"):
            dt.date.fromisoformat(record["last_claim_date"])
    return data


def save_state(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as out:
            tmp = Path(out.name)
            json.dump(data, out, ensure_ascii=False, sort_keys=True)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, path)
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        if tmp is not None and tmp.exists():
            tmp.unlink()


def cron(*args):
    proc = subprocess.run(["openclaw", "cron", *args], capture_output=True, text=True, timeout=25)
    if proc.returncode != 0:
        raise ScheduleError(f"OpenClaw cron {args[0]} failed (exit {proc.returncode})")
    return proc.stdout


def read_job(key, jobs):
    job_id, name, hour = JOBS[key]
    # Both ID and expected name/payload/clock must match, otherwise fail closed.
    matches = [j for j in jobs if j.get("id") == job_id]
    if len(matches) != 1:
        raise ScheduleError(f"Digest job identity mismatch: {key}")
    job = matches[0]
    schedule = job.get("schedule") or {}
    delivery = job.get("delivery") or {}
    if (job.get("name") != name or job.get("agentId") != "main"
            or job.get("sessionTarget") != "isolated"
            or (job.get("payload") or {}).get("kind") != "agentTurn"
            or schedule.get("kind") != "cron" or schedule.get("expr") != f"0 {hour} * * *"
            or schedule.get("tz") != str(TZ) or schedule.get("staggerMs") != 0
            or delivery.get("channel") != "telegram" or delivery.get("to") != TOPIC_CHAT
            or str(delivery.get("threadId")) != TOPICS[key] or delivery.get("accountId") is not None
            or not isinstance(job.get("enabled"), bool)):
        raise ScheduleError(f"Digest job specification mismatch: {key}")
    return job


def list_jobs():
    data = json.loads(cron("list", "--all", "--json"))
    if not isinstance(data.get("jobs"), list):
        raise ScheduleError("Invalid cron list response")
    return data["jobs"]


def initial_record(job):
    return {"mode": "daily" if job["enabled"] else "off"}


def record_for(data, key, job):
    return data["jobs"].get(key, initial_record(job))


def consistent(record, job):
    return job["enabled"] == (record["mode"] == "daily")


def presentation(key, record, job, now):
    return {
        "key": key, "name": JOBS[key][1], "mode": record["mode"],
        "enabled": record["mode"] != "off", "native_enabled": job["enabled"],
        "consistent": consistent(record, job),
        "next_due": next_slot(key, record, now) if consistent(record, job) else None,
        "last_dispatch": record.get("last_dispatch"),
    }


def status(data, now, key=None):
    jobs = list_jobs()
    return {"jobs": [presentation(k, record_for(data, k, job), job, now)
                     for k in ([key] if key else JOBS) for job in [read_job(k, jobs)]]}


def job_spec(job):
    # Runtime state and updated timestamps may change independently of this operation.
    return {k: v for k, v in job.items() if k not in {"enabled", "updatedAtMs", "state"}}


def set_mode(path, data, key, mode, now):
    job = read_job(key, list_jobs())
    record = record_for(data, key, job)
    if (job.get("state") or {}).get("runningAtMs") is not None:
        raise ScheduleError("Job is currently running; try after completion")
    expected_enabled = mode == "daily"
    if job["enabled"] != expected_enabled:
        cron("edit", JOBS[key][0], "--enable" if expected_enabled else "--disable")
        verified = read_job(key, list_jobs())
        if verified["enabled"] != expected_enabled or job_spec(verified) != job_spec(job):
            raise ScheduleError("Cron edit verification failed; schedule settings not committed")
        job = verified
    if record["mode"] != mode or key not in data["jobs"]:
        new_record = {**record, "mode": mode}
        if mode in CUSTOM:
            new_record["anchor_date"] = first_slot(key, now).isoformat()
        else:
            new_record.pop("anchor_date", None)
        data["jobs"][key] = new_record
        save_state(path, data)
    return presentation(key, record_for(data, key, job), job, now)


def already_ran_today(job, now):
    state = job.get("state") or {}
    if state.get("runningAtMs") is not None:
        return True
    last = state.get("lastRunAtMs")
    return isinstance(last, (int, float)) and dt.datetime.fromtimestamp(last / 1000, TZ).date() == now.date()


def tick(path, data, now):
    results = []
    today = now.date().isoformat()
    for key, record in data["jobs"].items():
        if not in_window(key, now) or not due_on(record, now.date()) or record.get("last_claim_date") == today:
            continue
        job = read_job(key, list_jobs())
        if not consistent(record, job):
            raise ScheduleError(f"Digest schedule/native state mismatch: {key}")
        # Persist the claim BEFORE dispatch. A timeout/crash must not cause a second run.
        record["last_claim_date"] = today
        record["last_dispatch"] = "already-running-or-ran-today" if already_ran_today(job, now) else "claimed"
        save_state(path, data)
        if record["last_dispatch"] != "claimed":
            results.append({"key": key, "result": record["last_dispatch"]})
            continue
        try:
            response = json.loads(cron("run", JOBS[key][0]))
            record["last_dispatch"] = "queued" if response.get("ok") is True and (response.get("enqueued") is True or response.get("ran") is True) else "not-queued"
        except (ScheduleError, ValueError, OSError, subprocess.TimeoutExpired):
            record["last_dispatch"] = "unknown"
        save_state(path, data)
        results.append({"key": key, "result": record["last_dispatch"]})
    return {"dispatches": results}


def main(argv=None):
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="action", required=True)
    reader = sub.add_parser("status")
    reader.add_argument("key", nargs="?", choices=JOBS)
    sub.add_parser("tick")
    setter = sub.add_parser("set")
    setter.add_argument("key", choices=JOBS)
    setter.add_argument("mode", choices=PERIODS)
    args = parser.parse_args(argv)
    # No persistent writes or gateway calls for an unconfigured background tick.
    if args.action == "tick" and not STATE.exists():
        print('{"dispatches":[]}')
        return 0
    STATE.parent.mkdir(parents=True, exist_ok=True)
    with STATE.with_suffix(".lock").open("a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        data = load_state(STATE)
        now = now_kyiv()
        if args.action == "status":
            result = status(data, now, args.key)
        elif args.action == "set":
            result = set_mode(STATE, data, args.key, args.mode, now)
        else:
            result = tick(STATE, data, now)
        print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ScheduleError, KeyError, TypeError, ValueError, OSError, subprocess.TimeoutExpired) as exc:
        print(f"Digest schedule error: {exc}", file=sys.stderr)
        raise SystemExit(1)
