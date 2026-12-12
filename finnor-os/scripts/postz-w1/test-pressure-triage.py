"""The retained CI summary must never publish raw owner input or convert a refusal to success."""
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("w1_episode", Path(__file__).with_name("run-linux-owning-episode.py"))
episode = importlib.util.module_from_spec(spec)
spec.loader.exec_module(episode)


class PressureTriage(unittest.TestCase):
    def test_receipt_distinguishes_an_earlier_legitimate_delivery_from_a_misclassified_native(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pressure = root / "internal-pressure"
            pressure.mkdir()
            private = "NEVER_EXPORT_FIXTURE_CONTENT"
            (root / "source-stage-terminal-1.json").write_text(json.dumps({
                "rows": [{"status": "INVALIDATED", "context": private}],
                "parents": [{"status": "PARTIAL", "failure": private, "parent_changed_after_deadline": False}]}))
            original = {"id": "old", "job_id": "source", "outcome": "running"}
            jobs = [{"id": "source", "type": "run_harness_program_v1", "payload": {"instruction": private}},
                    {"id": "native", "type": "run_compute_search_unit_v1", "payload": {"searchId": "D"}}]
            raw = json.dumps({
                "population": [{"label": "D_NATIVE_QUEUE_DEADLINE_MISSED", "searchId": "D"}],
                "held": {"job_delivery_attempts": [original], "p2_attempts": [{}]},
                "contended": {"jobs": jobs, "p2_attempts": [{}], "job_delivery_attempts": [
                    {**original, "outcome": "completed"},
                    {"id": "new", "job_id": "native", "outcome": "reconciliation_required", "failure_detail": private},
                    {"id": "adversarial", "job_id": "source", "outcome": private}]}},
                separators=(",", ":")).encode()
            (pressure / "contended-claim-cut.json").write_bytes(raw)
            receipt = episode.pressure_diagnostics(root)
            self.assertEqual(receipt["qualification"], "DIAGNOSTIC_ONLY")
            self.assertNotIn(private, json.dumps(receipt))
            out = receipt["contended"]
            self.assertEqual(out["cutSha256"], hashlib.sha256(raw).hexdigest())
            self.assertEqual(out["changedDeliveryCount"], 3)
            self.assertEqual((out["physicalAttemptsBefore"],out["physicalAttemptsAfter"]), (1,1))
            self.assertEqual([(d["cohort"],d["outcome"],d["newDelivery"]) for d in out["changedDeliveries"]], [
                ("OTHER","completed",False), ("D_NATIVE_QUEUE_DEADLINE_MISSED","reconciliation_required",True),
                ("OTHER","OTHER",True)])
            self.assertIs(receipt["terminalSources"][0]["parents"][0]["changedAfterDeadline"], False)

    def test_missing_cut_stays_unknown(self):
        with tempfile.TemporaryDirectory() as temp:
            self.assertIsNone(episode.pressure_diagnostics(Path(temp))["contended"])


if __name__ == "__main__":
    unittest.main()
