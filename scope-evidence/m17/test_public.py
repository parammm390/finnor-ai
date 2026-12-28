"""Replay the public protocol without importing the checker or product code."""
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

HERE = Path(__file__).resolve().parent


def run_cli(*args, stdin=None, status=0):
    result = subprocess.run([sys.executable, *args], cwd=HERE, input=stdin,
                            capture_output=True, timeout=30)
    if result.returncode != status or result.stderr:
        raise AssertionError((args, result.returncode, result.stdout, result.stderr))
    return result.stdout


class PublicProtocol(unittest.TestCase):
    def test_frozen_inputs(self):
        manifest = (HERE / "frozen.sha256").read_text().splitlines()
        self.assertEqual(len(manifest), 3)
        for line in manifest:
            digest, name = line.split("  ")
            self.assertEqual(sha256((HERE / name).read_bytes()).hexdigest(), digest, name)
        self.assertEqual(run_cli("make_candidate.py"), (HERE / "inputs/clean.json").read_bytes())

    def test_clean_result_and_all_optimal_ties(self):
        raw = run_cli("oracle.py", "inputs/clean.json")
        report = json.loads(raw)
        self.assertEqual(report["verdict"], "PASS")
        for name in ("neither", "hours", "window", "both"):
            plan = report["plans"][name]
            self.assertEqual(plan["best_usd"], 247000 if name == "both" else 159000)
        self.assertEqual(report["plans"]["neither"]["regret_usd"], 29000)
        self.assertEqual(report["downside_usd"], [-51200, -1800])
        self.assertEqual(len(report["events"]), 11)
        self.assertEqual(report["accounting"]["eligible"], 3)
        self.assertEqual(report["accounting"]["timely"], 2)
        with TemporaryDirectory() as directory:
            result = Path(directory) / "result.json"
            result.write_bytes(raw)
            rows = run_cli("crosscheck.py", result).splitlines()
        self.assertEqual([json.loads(row)["case"] for row in rows],
                         ["neither", "hours", "window", "both"])

    def test_public_challenges(self):
        rows = [json.loads(row) for row in run_cli("challenge.py").splitlines()]
        self.assertEqual(rows.pop(), {"required": 9, "additional": 26, "mismatches": 0})
        self.assertEqual(len({row["test"] for row in rows}), 35)
        for row in rows:
            self.assertEqual(row["expected"], row["observed"], row["test"])

    def test_ambiguous_input(self):
        for raw, reason in [(b'{"a":1,"a":2}', "unique_json_keys"), (b'NaN', "finite_json")]:
            refusal = json.loads(run_cli("oracle.py", "-", stdin=raw, status=1))
            self.assertEqual(refusal["check"], reason)
        invalid = json.loads(run_cli("oracle.py", "-", stdin=b"{", status=2))
        self.assertEqual(invalid["check"], "malformed_or_unreadable")


if __name__ == "__main__":
    unittest.main()
