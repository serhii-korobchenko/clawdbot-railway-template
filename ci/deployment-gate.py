#!/usr/bin/env python3
"""Read-only production deployment eligibility check; never deploys anything."""
import argparse
import fcntl
import json
import os
import re
import stat
import subprocess
from pathlib import Path

REPO = "serhii-korobchenko/clawdbot-railway-template"
BRANCH = "feature/prorok-candidate-quarantine-v3"
CONTEXT = "openclaw/workstation-ci"
PROJECT = "0933e4c0-6623-420e-881f-b050ad5e487f"
ENVIRONMENT = "deefe7e7-0228-4735-93b3-842919833827"
SERVICES = {
    "runtime": ("eb4220e6-927e-4a27-9c1e-75935978df18", "clawdbot-railway-template"),
    "dashboard": ("f422d7da-a986-40ab-aec4-0b057a7f8a21", "PROROK Dashboard"),
}
WORKSPACE = Path("/workspace")
REPO_PATH = WORKSPACE / "repos/clawdbot-railway-template"
RESULTS = WORKSPACE / "openclaw-ci/results"


class GateError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise GateError(message)


def command(label, args, cwd=None):
    try:
        p = subprocess.run(args, cwd=cwd, text=True, stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, timeout=60, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise GateError(f"{label}: unavailable or timed out") from exc
    require(p.returncode == 0, f"{label}: exit {p.returncode}")
    return p.stdout.strip()


def query(label, args, cwd=None):
    try:
        return json.loads(command(label, args, cwd))
    except json.JSONDecodeError as exc:
        raise GateError(f"{label}: invalid JSON") from exc


def private_path(path, directory=False):
    info = path.lstat()
    require(info.st_uid == os.getuid(), f"Unexpected owner: {path.name}")
    require(stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode),
            f"Unexpected file type: {path.name}")
    require(stat.S_IMODE(info.st_mode) == (0o700 if directory else 0o600),
            f"Unexpected permissions: {path.name}")
    return info


def one(items, label):
    require(len(items) == 1, f"Expected exactly one {label}, got {len(items)}")
    return items[0]


def read_ci_result(sha):
    runs = list(RESULTS.glob(f"run-*-{sha}-*"))
    require(runs, "No local CI result for requested SHA")
    # Reject malformed or untrusted result paths, even if not selected.
    ordered = sorted(((private_path(p, True).st_mtime_ns, p) for p in runs),
                     key=lambda pair: pair[0], reverse=True)
    require(len(ordered) == 1 or ordered[0][0] > ordered[1][0],
            "Ambiguous newest local CI run")
    run = ordered[0][1]
    result_file = run / "result.env"
    private_path(result_file)
    values = {}
    for line in result_file.read_text(encoding="utf-8").splitlines():
        key, sep, value = line.partition("=")
        require(sep and key not in values, "Malformed CI result")
        values[key] = value
    for k, v in {
        "repo": REPO, "branch": BRANCH, "sha": sha, "state": "success",
        "exit_code": "0", "status_context": CONTEXT, "status_verified": "1",
    }.items():
        require(values.get(k) == v, f"Local CI result mismatch: {k}")
    require(re.fullmatch(r"[0-9]+", values.get("status_id", "")),
            "Missing verified local status ID")
    private_path(run / "run.log")
    return values, run.name


def check_github(sha):
    head = query("GitHub branch", ["gh", "api", f"repos/{REPO}/branches/{BRANCH}"])
    require(head.get("name") == BRANCH, "GitHub branch mismatch")
    require(head.get("commit", {}).get("sha") == sha,
            "Requested SHA is not the current production-development HEAD")
    combined = query("GitHub status", ["gh", "api",
                     f"repos/{REPO}/commits/{sha}/status?per_page=100"])
    require(combined.get("sha") == sha, "GitHub status SHA mismatch")
    status = one([x for x in combined.get("statuses", [])
                  if x.get("context") == CONTEXT], "Workstation CI status")
    require(status.get("state") == "success", "GitHub Workstation CI is not successful")
    local, run = read_ci_result(sha)
    require(str(status.get("id")) == local["status_id"],
            "GitHub and local CI status IDs differ")
    return status["id"], run


def edge_nodes(connection):
    return [edge["node"] for edge in connection["edges"]]


def check_railway(target):
    sid, name = SERVICES[target]
    top = command("Local repository root", ["git", "rev-parse", "--show-toplevel"], REPO_PATH)
    require(Path(top).resolve() == REPO_PATH.resolve(), "Unexpected local repository root")
    origin = command("Local repository origin", ["git", "config", "--get", "remote.origin.url"], REPO_PATH)
    allowed = {prefix + REPO + suffix for prefix in
               ("https://github.com/", "git@github.com:", "ssh://git@github.com/")
               for suffix in ("", ".git")}
    require(origin in allowed, "Unexpected local repository origin")
    project = query("Railway project status", ["railway", "status", "--json"], REPO_PATH)
    require(project.get("id") == PROJECT and project.get("name") == "OpenClaw_bot",
            "Railway project mismatch")
    env = one([n for n in edge_nodes(project["environments"])
               if n.get("id") == ENVIRONMENT and n.get("name") == "production"],
              "Railway production environment")
    service = one([n for n in edge_nodes(env["serviceInstances"])
                   if n.get("serviceId") == sid and n.get("serviceName") == name],
                  "Railway service instance")
    require(service.get("environmentId") == ENVIRONMENT, "Service environment mismatch")
    source = service.get("source") or {}
    require(source.get("repo") == REPO, "Railway GitHub source repository mismatch")
    if source.get("branch") is not None:
        require(source["branch"] == BRANCH, "Railway source branch mismatch")
    latest = service.get("latestDeployment") or {}
    return {
        "service": name, "service_id": sid, "source_branch": source.get("branch"),
        "previous_deployment_id": latest.get("id"), "previous_state": latest.get("status"),
        "previous_sha": (latest.get("meta") or {}).get("commitHash"),
    }


def check(sha, target):
    require(re.fullmatch(r"[0-9a-f]{40}", sha), "Exact lowercase 40-character SHA required")
    require(os.getuid() == 10001, "Gate must run as Workstation dev")
    private_path(WORKSPACE, True)
    private_path(RESULTS, True)
    lock = RESULTS / ".lock"
    private_path(lock)
    with lock.open("r+") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise GateError("CI currently running") from exc
        status_id, run = check_github(sha)
        mapping = check_railway(target)
        # Recheck the mutable branch and status after the Railway read.
        status_id2, run2 = check_github(sha)
        require((status_id, run) == (status_id2, run2), "CI evidence changed during gate")
        return {
            "eligible": True, "deployment_authorized": False, "deployed": False,
            "repo": REPO, "branch": BRANCH, "sha": sha, "status_context": CONTEXT,
            "status_id": status_id, "ci_run": run, "project_id": PROJECT,
            "environment_id": ENVIRONMENT, **mapping,
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sha")
    parser.add_argument("target", choices=tuple(SERVICES))
    args = parser.parse_args()
    try:
        evidence = check(args.sha, args.target)
    except (GateError, OSError, KeyError, TypeError, ValueError) as exc:
        print(f"GATE REJECTED: {exc}")
        return 1
    print("GATE ELIGIBLE (read-only; separate deployment approval required)")
    print(json.dumps(evidence, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
