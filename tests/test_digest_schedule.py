import copy
import datetime as dt
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from scripts import digest_schedule_cli as d


def job(key, enabled=True):
    ident, name, hour = d.JOBS[key]
    return {
        "id": ident, "name": name, "agentId": "main",
        "sessionTarget": "isolated", "enabled": enabled,
        "schedule": {"kind": "cron", "expr": f"0 {hour} * * *", "tz": "Europe/Kyiv", "staggerMs": 0},
        "payload": {"kind": "agentTurn", "message": "original prompt"},
        "delivery": {"channel": "telegram", "to": d.TOPIC_CHAT, "threadId": int(d.TOPICS[key])},
        "state": {},
    }


def at(date, hour=6, minute=0):
    return dt.datetime.combine(dt.date.fromisoformat(date), dt.time(hour, minute), d.TZ)


class ScheduleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "schedule.json"
        self.data = d.load_state(self.path)
        self.jobs = {key: job(key) for key in d.JOBS}
        self.calls = []
        self.addCleanup(patch.stopall)
        patch.object(d, "list_jobs", side_effect=lambda: copy.deepcopy(list(self.jobs.values()))).start()
        patch.object(d, "cron", side_effect=self.cron).start()

    def cron(self, action, ident, *args):
        self.calls.append((action, ident, *args))
        key = next(k for k, spec in d.JOBS.items() if spec[0] == ident)
        if action == "edit":
            self.jobs[key]["enabled"] = args == ("--enable",)
            return "{}"
        if action == "run":
            return '{"ok":true,"enqueued":true}'
        raise AssertionError(action)

    def test_initial_status_and_no_writes(self):
        status = d.status(self.data, at("2027-01-02"))
        self.assertEqual([j["mode"] for j in status["jobs"]], ["daily", "daily"])
        self.assertEqual([j["next_due"] for j in status["jobs"]],
                         ["2027-01-02T07:00:00+02:00", "2027-01-02T09:00:00+02:00"])
        self.assertFalse(self.path.exists())
        self.assertEqual(self.calls, [])

    def test_custom_disables_only_selected_job_and_keeps_payload(self):
        before = copy.deepcopy(self.jobs)
        result = d.set_mode(self.path, self.data, "science", "3d", at("2027-01-02"))
        self.assertEqual(self.calls, [("edit", d.JOBS["science"][0], "--disable")])
        self.assertEqual(self.jobs["cases"], before["cases"])
        self.assertEqual(d.job_spec(self.jobs["science"]), d.job_spec(before["science"]))
        self.assertEqual(result["next_due"], "2027-01-02T09:00:00+02:00")
        self.assertEqual(d.load_state(self.path), self.data)

    def test_three_calendar_days_cross_month(self):
        d.set_mode(self.path, self.data, "cases", "3d", at("2027-01-30"))
        rec = self.data["jobs"]["cases"]
        self.assertTrue(d.due_on(rec, dt.date(2027, 2, 2)))
        self.assertFalse(d.due_on(rec, dt.date(2027, 2, 1)))
        self.assertEqual(d.next_slot("cases", rec, at("2027-01-30", 8)), "2027-02-02T07:00:00+02:00")

    def test_seven_calendar_days_keep_kyiv_time_across_dst(self):
        d.set_mode(self.path, self.data, "science", "7d", at("2027-03-26"))
        rec = self.data["jobs"]["science"]
        first = d.next_slot("science", rec, at("2027-03-26"))
        second = d.next_slot("science", rec, at("2027-03-26", 10))
        self.assertEqual(first, "2027-03-26T09:00:00+02:00")
        self.assertEqual(second, "2027-04-02T09:00:00+03:00")

    def test_same_mode_keeps_anchor(self):
        d.set_mode(self.path, self.data, "cases", "3d", at("2027-01-02"))
        d.set_mode(self.path, self.data, "cases", "3d", at("2027-01-03"))
        self.assertEqual(self.data["jobs"]["cases"]["anchor_date"], "2027-01-02")
        self.assertEqual(len(self.calls), 1)

    def test_switch_off_and_back_to_daily(self):
        d.set_mode(self.path, self.data, "cases", "3d", at("2027-01-02"))
        off = d.set_mode(self.path, self.data, "cases", "off", at("2027-01-03"))
        self.assertIsNone(off["next_due"])
        self.assertEqual(d.tick(self.path, self.data, at("2027-01-05", 7))["dispatches"], [])
        daily = d.set_mode(self.path, self.data, "cases", "daily", at("2027-01-05", 8))
        self.assertTrue(daily["native_enabled"])
        self.assertEqual(daily["next_due"], "2027-01-06T07:00:00+02:00")

    def test_due_only_at_slot_and_replay_after_restart(self):
        d.set_mode(self.path, self.data, "cases", "3d", at("2027-01-02"))
        self.assertEqual(d.tick(self.path, self.data, at("2027-01-02", 6, 59))["dispatches"], [])
        self.assertEqual(d.tick(self.path, self.data, at("2027-01-03", 7))["dispatches"], [])
        self.assertEqual(d.tick(self.path, self.data, at("2027-01-02", 7, 2))["dispatches"], [])
        self.assertEqual(d.tick(self.path, self.data, at("2027-01-02", 7))["dispatches"],
                         [{"key": "cases", "result": "queued"}])
        self.assertEqual(d.tick(self.path, d.load_state(self.path), at("2027-01-02", 7, 1))["dispatches"], [])
        self.assertEqual(self.calls[-1], ("run", d.JOBS["cases"][0]))
        self.assertEqual(len(self.calls), 2)

    def test_timeout_is_claimed_and_never_retried(self):
        d.set_mode(self.path, self.data, "science", "7d", at("2027-01-02"))
        with patch.object(d, "cron", side_effect=subprocess.TimeoutExpired("openclaw", 25)) as call:
            result = d.tick(self.path, self.data, at("2027-01-02", 9))
            self.assertEqual(result["dispatches"][0]["result"], "unknown")
            d.tick(self.path, d.load_state(self.path), at("2027-01-02", 9, 1))
            call.assert_called_once()

    def test_running_or_already_run_today_not_dispatched(self):
        d.set_mode(self.path, self.data, "cases", "7d", at("2027-01-02"))
        self.jobs["cases"]["state"]["lastRunAtMs"] = at("2027-01-02", 6).timestamp() * 1000
        result = d.tick(self.path, self.data, at("2027-01-02", 7))
        self.assertEqual(result["dispatches"][0]["result"], "already-running-or-ran-today")
        self.assertEqual(len(self.calls), 1)

    def test_wrong_spec_and_native_mismatch_fail_closed(self):
        self.jobs["cases"]["schedule"]["tz"] = "UTC"
        with self.assertRaises(d.ScheduleError):
            d.set_mode(self.path, self.data, "cases", "off", at("2027-01-02"))
        self.assertEqual(self.calls, [])
        self.jobs["cases"] = job("cases")
        d.set_mode(self.path, self.data, "cases", "3d", at("2027-01-02"))
        self.jobs["cases"]["enabled"] = True
        with self.assertRaises(d.ScheduleError):
            d.tick(self.path, self.data, at("2027-01-02", 7))
        self.assertEqual(len(self.calls), 1)

    def test_wrong_delivery_topic_or_chat_rejected(self):
        self.jobs["cases"]["delivery"]["threadId"] = 276
        with self.assertRaises(d.ScheduleError):
            d.set_mode(self.path, self.data, "cases", "off", at("2027-01-02"))
        self.jobs["cases"]["delivery"]["threadId"] = 74
        self.jobs["cases"]["delivery"]["to"] = "-100123"
        with self.assertRaises(d.ScheduleError):
            d.set_mode(self.path, self.data, "cases", "off", at("2027-01-02"))
        self.assertEqual(self.calls, [])

    def test_topic_status_isolated_from_other_job(self):
        self.jobs["cases"]["schedule"]["tz"] = "UTC"
        result = d.status(self.data, at("2027-01-02"), "science")
        self.assertEqual([j["key"] for j in result["jobs"]], ["science"])

    def test_running_job_cannot_change_mode(self):
        self.jobs["cases"]["state"]["runningAtMs"] = 1
        with self.assertRaises(d.ScheduleError):
            d.set_mode(self.path, self.data, "cases", "off", at("2027-01-02"))
        self.assertEqual(self.calls, [])

    def test_switch_after_slot_starts_next_calendar_day(self):
        result = d.set_mode(self.path, self.data, "cases", "7d", at("2027-01-02", 7, 1))
        self.assertEqual(result["next_due"], "2027-01-03T07:00:00+02:00")


if __name__ == "__main__":
    unittest.main()
