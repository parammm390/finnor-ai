"""Synthetic public records. No business identifier, latent outcome or reading in this feed."""
import json
import sys


def row(key, subject, field, value, source, unit="record", at=-10, seen=None,
        rights=None, parents=(), rev=1, replaces=None, until=None, uncertainty="recorded"):
    if seen is None:
        seen = {"planner": at, "controller": at, "auditor": at}
    return dict(id=key, subject=subject, field=field, value=value, source=source,
                unit=unit, at=at, until=until, seen=seen, rights=rights or list(seen),
                parents=list(parents), rev=rev, replaces=replaces, uncertainty=uncertainty)


def edge(key, a, b, minutes, price, floor, resource, op="haul", capacity=1):
    return dict(key=key, start=a, end=b, minutes=minutes, cost=price, floor=floor,
                capacity=capacity, resource=resource, op=op, cutoff=5, consent=True)


def public(variant="pair"):
    allowed = ["haul", "inspect"]
    names = ["feeder", "stamp", "desk"]
    labels = ["feeder available", "label signed", "returns desk staffed"]
    values = [[4, 16], [2, 5], [7, 22]]
    scopes = ["bay clock", "ticket desk", "timecard"]
    a, b, dest = "bindery", "packing", "dock"
    if variant == "transfer":
        names = ["render", "clearance", "headsets"]
        labels = ["render farm available", "rights cleared", "support shift begins"]
        values = [[2, 5], [4, 16], [7, 22]]
        scopes = ["scheduler", "licence log", "staff rota"]
        a, b, dest = "studio", "encode", "playout"
        allowed = ["transmit", "inspect"]
    offers = [edge("direct", a, dest, 18, 10000, 8700, "lane", allowed[0])]
    fallback = dict(margin=6000, expires=1, extended=5, hold=400, resource="lane")
    order = dict(origin=a, target=dest, units=1, reward=26000, due=30, book_by=5,
                 capacity_unit="lot", time_unit="min", money_unit="USD cent")
    costs = dict(delay=100, failed=200, rescue=500, compute=2, budget=16000, max_reads=1)
    if variant in {"broken", "stop"}:
        order["due"] = 20
    if variant == "stop":
        fallback["margin"] = -800
    if variant == "relay":
        values[0] = [11, 15]
        offers += [edge("feed", a, "crossdock", 5, 5200, 4500, "van"),
                   edge("trunk", "crossdock", dest, 5, 5900, 5500, "shuttle")]
    if variant == "thin":
        order["reward"] = 17800
    if variant == "switch":
        values = [[4, 5], [6, 14], [6, 21]]
    if variant in {"joint","exchange","mirror"}:
        values = [[4, 16], [4, 16], [2, 30]]
    gates = {n:dict(label=label, values=v, unit="min", weights=[1, 1])
             for n, label, v in zip(names, labels, values)}
    steps = [dict(node=b, needs=names[:2], minutes=4)]
    probes = [dict(key=s, gate=n, fee=f, minutes=m, owner=s, role="planner",
                   response=[4, 5], reliability=[1,1], op="inspect", unit="min")
              for s, n, f, m in zip(scopes, names, [600, 300, 100], [3, 2, 1])]
    if variant in {"exchange", "mirror"}:
        gates[names[0]]["weights"] = [18,7] if variant=="exchange" else [13,7]
        gates[names[1]]["weights"] = [4,1] if variant=="exchange" else [9,1]
        if variant=="exchange":
            probes[0]["fee"] = 3500
    if variant == "unknown":
        for p in probes:
            p["response"] = None
        for g in gates.values():
            g["weights"] = None
    if variant in {"noisy","degraded","uncalibrated"}:
        probes[0]["reliability"]={"noisy":[4,5],"degraded":[3,4],"uncalibrated":None}[variant]
    if variant == "selective":
        probes[0].update(response=[1,2], by_value=[[1,5],[4,5]])
    if variant == "forecast_late":
        probes[0]["minutes"] = 6
    if variant == "costly":
        probes[0]["fee"] = 5400
    probes += [dict(probes[0], key="archive", fee=0, minutes=8),
               dict(probes[0], key="restricted", role="manager", fee=0)]
    return [
        row("P1", "lot", "policy", dict(default="local", rule="queue_only", veto="controller"), "desk manual"),
        row("C1", "lot", "order", order, "order sheet", "min, lot, USD cent"),
        row("G1", "lot", "gates", gates, "capacity survey", "min", uncertainty="finite scenarios"),
        row("S1", "lot", "steps", steps, "routing sheet", "min"),
        row("R1", "lot", "offers", offers, "rate cards", "min, lot, USD cent"),
        row("F1", "lot", "fallback", fallback, "local order", "min, USD cent"),
        row("T1", "lot", "tariff", costs, "cost ledger", "USD cent, min"),
        row("I1", "lot", "instruments", probes, "access register", "min, USD cent", uncertainty="scenario SLA"),
        row("A1", "lot", "permissions", dict(qualified=allowed, role="planner",
                people=["operator A", "operator B"], veto="controller"), "training register"),
    ]


if __name__ == "__main__":
    print(json.dumps(public(sys.argv[1] if len(sys.argv) > 1 else "pair"), sort_keys=True))
