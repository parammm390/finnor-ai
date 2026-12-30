"""Executable constraints. No dependency on the economic selector or the lab."""
from itertools import product
from fractions import Fraction
from .records import require, whole


def unique(rows):
    keys = [x["key"] for x in rows]
    require(len(set(keys)) == len(keys) and all(isinstance(k, str) and k and
            "+" not in k and k not in {"local", "stop"} for k in keys), "duplicate or reserved key")


def validate(t):
    order, f, fees = t["order"], t["fallback"], t["tariff"]
    require((order["time_unit"], order["money_unit"], order["capacity_unit"]) ==
            ("min", "USD cent", "lot"), "incompatible contract units")
    for field in ("units", "due", "book_by"):
        whole(order[field], 1)
    require(order["origin"] != order["target"] and order["book_by"] <= order["due"], "order")
    whole(order["reward"])
    require(type(f["margin"]) is int and whole(f["expires"]) <= whole(f["extended"]), "option terms")
    whole(f["hold"])
    for field in ("failed", "rescue", "delay", "compute", "budget"):
        whole(fees[field])
    registry = t["permissions"].get("monitoring",{})
    monitored = bool(registry) or any("audit" in p for p in t["instruments"])
    require(registry == {p["key"]:p["audit"] for p in t["instruments"] if "audit" in p},
            "measurement coverage differs from authority register")
    require(set(t["permissions"].get("interlocks",{}))<=set(registry),"unmonitored interlock")
    if monitored:
        require("monitor" in fees, "missing audit cost")
    audit_fee = whole(fees.get("monitor",0))
    require(fees["max_reads"] == 1 and fees["budget"] >= fees["compute"]+audit_fee, "budget")
    for g in t["gates"].values():
        require(g["unit"] == "min" and len(set(g["values"])) == len(g["values"]) > 0, "gate units/range")
        for v in g["values"]:
            whole(v)
        if g["weights"] is not None:
            require(len(g["weights"]) == len(g["values"]), "scenario count")
            for w in g["weights"]:
                whole(w, 1)
    nodes = set(t["gates"])
    for step in t["steps"]:
        whole(step["minutes"])
        require(step["node"] not in nodes and step["needs"] and
                set(step["needs"]) <= nodes, "invalid topological order")
        nodes.add(step["node"])
    require(t["steps"], "no finished step")
    unique(t["offers"])
    for e in t["offers"]:
        for field in ["minutes", "cost", "floor", "capacity", "cutoff"]:
            whole(e[field])
        require(e["resource"] and e["start"] != e["end"], "edge")
    unique(t["instruments"])
    for p in t["instruments"]:
        require(p["gate"] in t["gates"] and p["unit"] == "min", "sensor")
        whole(p["fee"])
        whole(p["minutes"], 1)
        if p["response"] is not None:
            a, b = p["response"]
            require(whole(a) <= whole(b, 1), "response range")
        if p.get("reliability") is not None:
            a,b=p["reliability"]
            require(whole(a,1)<=whole(b,1), "reliability range")
            if a!=b:
                require(len(t["gates"][p["gate"]]["values"])==2 and "by_value" not in p,
                        "need complete joint measurement channel")
        if "by_value" in p:
            g = t["gates"][p["gate"]]
            require(all(x["weights"] for x in t["gates"].values()) and p["response"]
                    and len(p["by_value"])==len(g["values"]), "unsupported response evidence")
            for a, b in p["by_value"]:
                require(whole(a) <= whole(b, 1), "conditional response range")
            marginal=sum(w*Fraction(*r) for w,r in zip(g["weights"],p["by_value"]))/sum(g["weights"])
            require(marginal==Fraction(*p["response"]), "inconsistent response evidence")
    return t


def worlds(t):
    keys = sorted(t["gates"])
    parts = []
    for key in keys:
        g = t["gates"][key]
        weights = g["weights"]
        parts.append([(x, None if weights is None else Fraction(weights[i], sum(weights)))
                      for i, x in enumerate(g["values"])])
    for seq in product(*parts):
        values, mass = {}, Fraction(1)
        for k, (v, w) in zip(keys, seq):
            values[k] = v
            if mass is not None:
                mass = None if w is None else mass * w
        yield values, mass


def ready(t, values):
    end = dict(values)
    for s in t["steps"]:
        end[s["node"]] = max(end[x] for x in s["needs"]) + s["minutes"]
    return end[t["steps"][-1]["node"]]


def legal_read(t, p):
    # An alias for the same physical device cannot evade its required audit.
    if "audit" not in p and any("audit" in other and other["owner"]==p["owner"]
                                for other in t["instruments"]):
        return False
    return (p.get("reliability") is not None and p["role"] == t["permissions"]["role"] == "planner" and
            p["op"] in t["permissions"]["qualified"] and p["minutes"] <= t["order"]["book_by"])


def check_route(t, action, now, held):
    """Rebuild from signed-off local terms. Never trust a solver's price or feasibility flag."""
    order, f = t["order"], t["fallback"]
    require(whole(now) <= order["book_by"], "booking window closed")
    if action == "stop":
        return []
    if action == "local":
        require(now <= f["extended" if held else "expires"], "option expired")
        return []
    cursor, used = order["origin"], set()
    seen, edges = {cursor}, []
    catalog = {e["key"]: e for e in t["offers"]}
    for key in action.split("+"):
        require(key in catalog, "unknown operation")
        e = catalog[key]
        require(e["start"] == cursor and e["end"] not in seen, "disconnected path")
        require(e["op"] in t["permissions"]["qualified"], "operation unqualified")
        require(e["consent"] is True and e["floor"] <= e["cost"], "counterparty decline")
        require(e["capacity"] >= order["units"] and now <= e["cutoff"], "capacity or cutoff")
        require(e["resource"] not in used, "double allocation")
        cursor = e["end"]
        used.add(e["resource"])
        seen.add(cursor)
        edges.append(e)
    require(cursor == order["target"], "unfinished path")
    return edges


def charge(t, p, held, time, failed=False, refusal=0):
    fees = t["tariff"]
    return {**({"monitor":fees["monitor"]} if "monitor" in fees else {}),
            "compute": fees["compute"] * (1 + int(p is not None or time > 0)),
            "read": p["fee"] if p else 0, "displacement": t["fallback"]["hold"] if held else 0,
            "delay": time * fees["delay"], "failure": fees["failed"] if failed else 0,
            "rescue": (int(failed) + refusal) * fees["rescue"]}


def demand(t, action):
    if action == "local":
        return [t["fallback"]["resource"]]
    if action == "stop":
        return []
    by_key = {e["key"]:e["resource"] for e in t["offers"]}
    return [by_key[k] for k in action.split("+")]
