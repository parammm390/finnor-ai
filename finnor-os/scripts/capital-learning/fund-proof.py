"""Export only bounded public fixture diagnostics after checking the S5 readbacks."""
import json
import math
from pathlib import Path
import sys

base = Path(sys.argv[1])


def read(path):
    return json.loads((base/path).read_bytes())


def require(condition):
    if not condition:
        raise ValueError("unverified controlled allocation")


def label(problem, ids):
    names = {p["ref"]["id"]: p["problem"]["actions"][0]["id"] for p in problem["policies"]}
    require(sorted(names.values()) == ["programme-"+s for s in "ABCD"])
    return sorted(names[i][-1] for i in ids)


def verify(clearing, original, independent):
    check = original["certificate"]["check"]
    require(original["certificate"] == clearing["certificate"] and clearing["status"] == "FEASIBLE")
    require(original["reservation"]["status"] == "RESERVED" and not original["executionAuthorityGranted"])
    require(check["objective"] == independent["exact"]["optimum"])
    require(sorted(check["selectedPolicyIds"]) == sorted(independent["exact"]["selected"]))
    require(clearing["compute"]["cost"]["money"] is None)
    elapsed = clearing["compute"]["usage"]["elapsedMs"]
    require(math.isfinite(elapsed) and 0 <= elapsed < 60000)
    return dict(selected=label(original["problem"],check["selectedPolicyIds"]), worstValue=check["objective"],
                localClearingMs=round(elapsed,2), operatingCost=None)


results = read("results.json")
checks = {c["id"]: c["status"] for c in results["cases"]}
required = ["coupled-choice-original-covenant-and-bound", "issuer-identity-foreign-scope-and-revision",
            "reclear-after-covenant-shock", "independent-final-accountability-readback"]
require(all(checks.get(case) == "PASS" for case in required))
before = read("coupled/owner-and-reference.json")
after = read("coupled/reclear.json")
base_case = verify(before["cleared"], before["issued"], before["independent"])
changed = verify(after["result"], after["read"], after["verified"])
review = read("coupled/resilience.json")
model = next(m["result"] for m in review["models"] if m["certificate"] == before["issued"]["certificate"]["ref"]["id"])
require(model["checked"] == 16 and not model["executionAuthorityGranted"] and review["economicCredit"] is None)
require(base_case["selected"] == ["B","C"] and changed["selected"] == ["A"])
levels = []
for row in model["stress"]:
    selected = label(before["issued"]["problem"], row["best"]["selected"])
    levels.append(dict(bps=row["bps"], feasible=row["feasible"], selected=selected,
                       worstValue=row["best"]["objective"], originalSurvives=row["originalSurvives"]))
require([s["bps"] for s in levels] == [0,500,1000,2000])
require(levels[-1]["selected"] == changed["selected"] and levels[-1]["worstValue"] == changed["worstValue"])
require(levels[2]["originalSurvives"] and not levels[3]["originalSurvives"])
accounts = {r["name"]: r for r in read("final-independent-readback.json")}
for name in ("coupled","stressed"):
    scope = accounts[name]
    require(scope["effects"] == scope["receipts"] == 0 and scope["role"]["rolbypassrls"] is False)
    require([r["status"] for r in scope["reservations"]] == ["RELEASED"])
print(json.dumps(dict(qualification="CONTROLLED_MODEL_ONLY", original=base_case, stress=levels, reclear=changed,
                      finalReservationStatus="RELEASED", externalEffects=0, economicCredit=None), indent=2))
