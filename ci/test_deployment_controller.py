"""Controller unit tests: Railway mutation is always mocked."""
import contextlib
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("deployment_gate", Path(__file__).with_name("deployment-gate.py"))
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)

SHA = "a" * 40
SID = gate.SERVICES["runtime"][0]
APPROVAL = f"deploy:{SHA}:{SID}"
DEPLOY_ID = "013e653b-3c2a-4778-83b1-6ec17e505067"
EVIDENCE = {"sha": SHA, "service_id": SID, "environment_id": gate.ENVIRONMENT,
            "project_id": gate.PROJECT, "eligible": True, "deployment_authorized": False}


class ControllerTests(unittest.TestCase):
    def test_missing_approval_blocks_before_gate(self):
        with patch.object(gate, "locked_check") as lock, patch.object(gate, "query") as query:
            with self.assertRaisesRegex(gate.GateError, "Explicit approval"):
                gate.execute(SHA, "runtime", None)
            lock.assert_not_called()
            query.assert_not_called()

    def test_wrong_service_approval_blocks(self):
        approval = f"deploy:{SHA}:{gate.SERVICES['dashboard'][0]}"
        with patch.object(gate, "locked_check") as lock, patch.object(gate, "query") as query:
            with self.assertRaisesRegex(gate.GateError, "Explicit approval"):
                gate.execute(SHA, "runtime", approval)
            lock.assert_not_called()
            query.assert_not_called()

    def test_exact_sha_service_and_environment(self):
        with patch.object(gate, "locked_check", return_value=contextlib.nullcontext(EVIDENCE)), \
             patch.object(gate, "create_journal") as create, \
             patch.object(gate, "update_journal") as update, \
             patch.object(gate, "query", return_value={"data": {"serviceInstanceDeployV2": DEPLOY_ID}}) as query:
            result = gate.execute(SHA, "runtime", APPROVAL)
            args = query.call_args.args[1]
            self.assertIn(f"serviceId={SID}", args)
            self.assertIn(f"environmentId={gate.ENVIRONMENT}", args)
            self.assertIn(f"commitSha={SHA}", args)
            self.assertIn("commitSha: $commitSha", args[2])
            self.assertEqual(result["deployment_id"], DEPLOY_ID)
            self.assertEqual(result["request_state"], "submitted")
            create.assert_called_once()
            update.assert_called_once()
            query.assert_called_once()

    def test_rejected_gate_never_mutates(self):
        with patch.object(gate, "locked_check", side_effect=gate.GateError("gate rejected")), \
             patch.object(gate, "query") as query:
            with self.assertRaisesRegex(gate.GateError, "gate rejected"):
                gate.execute(SHA, "runtime", APPROVAL)
            query.assert_not_called()

    def test_existing_journal_prevents_duplicate_mutation(self):
        with patch.object(gate, "locked_check", return_value=contextlib.nullcontext(EVIDENCE)), \
             patch.object(gate, "create_journal", side_effect=gate.GateError("already exists")), \
             patch.object(gate, "query") as query:
            with self.assertRaisesRegex(gate.GateError, "already exists"):
                gate.execute(SHA, "runtime", APPROVAL)
            query.assert_not_called()

    def test_uncertain_api_outcome_is_not_retried(self):
        with patch.object(gate, "locked_check", return_value=contextlib.nullcontext(EVIDENCE)), \
             patch.object(gate, "create_journal"), \
             patch.object(gate, "update_journal") as update, \
             patch.object(gate, "query", side_effect=gate.GateError("timeout")) as query:
            with self.assertRaisesRegex(gate.GateError, "outcome uncertain"):
                gate.execute(SHA, "runtime", APPROVAL)
            self.assertEqual(update.call_args.args[1]["request_state"], "unknown")
            query.assert_called_once()

    def test_journal_exclusive_creation(self):
        with tempfile.TemporaryDirectory() as root:
            with patch.object(gate, "DEPLOYMENTS", Path(root)):
                path = gate.journal_path(SHA, "runtime")
                gate.create_journal(path, {"request_state": "requesting"})
                with self.assertRaisesRegex(gate.GateError, "already exists"):
                    gate.create_journal(path, {"request_state": "requesting"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
