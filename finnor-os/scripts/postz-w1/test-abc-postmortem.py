from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import tempfile
import unittest
s = spec_from_file_location("w1", Path(__file__).with_name("run-linux-owning-episode.py"))
w1 = module_from_spec(s)
s.loader.exec_module(w1)


class Postmortem(unittest.TestCase):
    def test_partial_owner_does_not_manufacture_C_or_leak_inputs(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td)
            work = p / "ADAPTIVE-redacted"
            work.mkdir()
            (work / w1.ABC_C_MARKERS[0][1]).write_text("SECRET_PRIVATE_INPUT")
            (p/"results.json").write_text(json.dumps({"results":[
                {"id":w1.ABC_IDS[i], "status":"PASS", "observed":"SECRET_PRIVATE_INPUT","durationMs":i+15}
                for i in [0,1]]}))
            r = w1.abc_diagnostics(p)
            self.assertEqual([c["recordedOutcome"] for c in r["originalCases"]],["PASS","PASS","NO_TERMINAL_OBSERVATION"])
            self.assertEqual(r["originalCArtifactCounts"][w1.ABC_C_MARKERS[0][0]],1)
            self.assertIsNone(r["originalCases"][-1]["ownerElapsedMs"])
            self.assertNotIn("SECRET",json.dumps(r))
            self.assertEqual(r["qualification"],"DIAGNOSTIC_ONLY")

    def test_malformed_and_missing_leave_all_unknown(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td)
            for data in [None,"{broken"]:
                if data: (p/"results.json").write_text(data)
                r = w1.abc_diagnostics(p)
                self.assertTrue(all(i["recordedOutcome"]=="NO_TERMINAL_OBSERVATION" for i in r["originalCases"]))


if __name__ == "__main__":
    unittest.main()
