import json
import runpy
import unittest
from pathlib import Path

base = Path(__file__).parent
host = runpy.run_path(str(base / "prepare-activation.py"))
contract = json.loads((host["ROOT"] / "infra/deployment/production.contract.json").read_text())
survey = runpy.run_path(str(base / "check-postgres-host.py"))["survey"]
profile = contract["release"]["deliveryProfiles"]["ec2"]
instance = profile["missingPlanPushTarget"]["instanceId"]


class OriginTests(unittest.TestCase):
    def read(self, region, service, action, *args):
        self.assertEqual(region, "us-east-1")
        return {
            "get-caller-identity": {"Account": profile["accountId"]},
            "describe-instances": {"Reservations": [{"Instances": [{"InstanceId": instance, "State": {"Name": "running"},
                                                                      "Architecture": "arm64", "InstanceType": "t4g.xlarge"}]}]},
            "describe-volumes": {"Volumes": [{"Attachments": [{"InstanceId": instance, "State": "attached",
                                      "Device": "/dev/test", "DeleteOnTermination": True}], "Encrypted": True, "Size": 42}]},
            "get-account-plan-state": {"accountPlanType": "FREE", "accountPlanStatus": "ACTIVE"},
        }[action]

    def test_budget_and_disk_risk(self):
        data = survey(contract, host, instance, 12000, self.read)
        self.assertEqual(data["releaseMinimumMiB"], 12288)
        self.assertEqual(data["currentSurplusMiB"], -288)
        self.assertTrue(data["volumes"][0]["deleteOnTermination"])
        self.assertFalse(data["cutoverAuthorized"])
        self.assertFalse(survey(contract, host, instance, 24576, self.read)["cutoverAuthorized"])

    def test_wrong_host_or_account(self):
        with self.assertRaises(ValueError):
            survey(contract, host, "wrong", 24576, lambda *_: self.fail())
        with self.assertRaises(ValueError):
            survey(contract, host, instance, 24576, lambda *_: {"Account": "wrong"})


if __name__ == "__main__":
    unittest.main()
