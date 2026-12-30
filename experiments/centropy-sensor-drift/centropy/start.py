"""Local starting policy. Follow the posted instruction using the published fallback."""
from .records import contract, require


def baseline(rows):
    t, refs = contract(rows)
    action = t["policy"]["default"]
    require(action in ("local", "stop"), "ordinary policy only")
    if action == "local" and t["fallback"]["margin"] <= 0:
        action = "stop"
    return {"action": action, "time": 0, "source": refs["policy"]}
