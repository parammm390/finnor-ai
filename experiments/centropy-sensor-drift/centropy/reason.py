"""One-observation decision under explicit finite scenarios or vacuous probability bounds."""
from fractions import Fraction as F
from collections import defaultdict
from itertools import product
from .metrology import inspect, loss_test
from .records import Invalid, contract, require, digest, encode
from .physics import ready, legal_read, check_route, charge, validate, worlds


def enumerate_routes(t):
    graph = defaultdict(list)
    for offer in t["offers"]:
        graph[offer["start"]].append(offer)
    def extend(where, path, visited):
        if where == t["order"]["target"]:
            yield "+".join(path)
            return
        for e in graph[where]:
            if e["end"] not in visited:
                yield from extend(e["end"], path+[e["key"]], visited|{e["end"]})
    origin = t["order"]["origin"]
    return ["stop", "local"] + sorted(extend(origin, [], {origin}))


def span(pairs):
    if any(p is None for v, p in pairs):
        a = [v for v, p in pairs]
        return min(a), max(a)
    num = sum(v*p for v, p in pairs)
    ev = num / sum(p for v, p in pairs)
    return ev, ev


def fmt(x):
    return [str(F(n)) for n in x]


def result(t, action, edges, time, w):
    if action == "stop":
        return 0
    if action == "local":
        return t["fallback"]["margin"]
    finish = max(ready(t, w), time) + sum(e["minutes"] for e in edges)
    return int(finish <= t["order"]["due"]) * t["order"]["reward"] - sum(e["cost"] for e in edges)


def menu(t, states, when, hold, cost):
    feasible = {}
    for key in enumerate_routes(t):
        try:
            edges = check_route(t, key, when, hold)
        except Invalid:
            continue
        commitment = sum(e["cost"] for e in edges) + (max(0, -t["fallback"]["margin"]) if key == "local" else 0)
        if commitment + cost > t["tariff"]["budget"]:
            continue
        pay = [result(t, key, edges, when, w) - cost for w, p in states]
        feasible[key] = span(list(zip(pay, [p for w,p in states])))
    return feasible


def choose(scores):
    # Prefer the guaranteed floor, then the least irreversible tie.
    return min(scores, key=lambda k: (-scores[k][0], k != "stop", k != "local", k))


def resolve(t, states, p, held, when, failed=False):
    cost = charge(t, p, held, when, failed)
    scores = menu(t, states, when, held, sum(cost.values()))
    if not scores:
        return None
    winner = choose(scores)
    return dict(action=winner, time=when, costs=cost, net=fmt(scores[winner]),
                alternatives={k: fmt(v) for k,v in scores.items()})


def partitions(t, states, p):
    """Likelihood of the *reported* value given the actual value. Exact or binary symmetric."""
    groups=defaultdict(list)
    accuracy=F(*p["reliability"])
    for w, weight in states:
        for report in t["gates"][p["gate"]]["values"]:
            likelihood=accuracy if report==w[p["gate"]] else 1-accuracy
            if likelihood:
                groups[report].append((w,None if weight is None else weight*likelihood))
    return groups


def price(t, states, p, held):
    # The fallback must still be possible when the answering window closes.
    timeout = t["order"]["book_by"]
    # Allow informative silence only with explicit, internally consistent conditional rates.
    rates = {}
    misses = states
    if "by_value" in p:
        rates = {value:F(*r) for value,r in zip(t["gates"][p["gate"]]["values"],p["by_value"])}
        misses = [(w,m*(1-rates[w[p["gate"]]])) for w,m in states if rates[w[p["gate"]]]<1] or states
    miss = resolve(t, misses, p, held, timeout, True)
    if not miss:
        return
    groups = partitions(t,states,p)
    parts, hit = [], []
    for value, group in sorted(groups.items()):
        pick = resolve(t, group, p, held, p["minutes"])
        if not pick:
            return
        pick["observed"] = value
        arrivals = {}
        for route in pick["alternatives"]:
            edges = check_route(t,route,p["minutes"],held)
            if edges:
                times = [max(ready(t,w),p["minutes"]) + sum(e["minutes"] for e in edges)
                         for w,m in group]
                on_time = [(int(v<=t["order"]["due"]),mass) for v,(w,mass) in zip(times,group)]
                arrivals[route] = dict(range_min=[min(times),max(times)], p_on_time=fmt(span(on_time)))
        pick["predicted_arrivals"] = arrivals
        pick["falsified_by"] = [v for v in sorted(groups) if v != value]
        pick["possible_actual"] = sorted({w[p["gate"]] for w,m in group})
        parts.append(pick)
        for w, weight in group:
            edges = check_route(t, pick["action"], p["minutes"], held)
            payoff = result(t, pick["action"], edges, p["minutes"], w) - sum(pick["costs"].values())
            if rates:
                weight *= rates[value]
            hit.append((payoff, weight))
    no = tuple(map(F, miss["net"]))
    yes = span(hit) if not rates or any(m for v,m in hit) else no
    if p["response"] is None:
        net = min(yes[0], no[0]), max(yes[1], no[1])
    else:
        q = F(*p["response"])
        net = tuple(q*a + (1-q)*b for a,b in zip(yes,no))
    return dict(instrument=p["key"], field=p["gate"], hold=held, branches=parts,
                fallback=miss, net=fmt(net), on_time=fmt(yes), timeout=timeout,
                silence="conditional record" if rates else "no update",
                changes=len({pick["action"] for pick in parts} | {miss["action"]}) > 1)


def guarded_price(t, states, p, held, audit):
    """Evaluate complete binary action maps over the joint rectangular confidence set."""
    when = p["minutes"]
    timeout = t["order"]["book_by"]
    miss = resolve(t, states, p, held, timeout, True)
    costs = charge(t, p, held, when)
    paid = sum(costs.values())
    actions = menu(t, states, when, held, paid)
    if not actions or not miss:
        return None
    values = [c["state"] for c in audit["classes"]]
    limits = [tuple(map(F, c["recent"]["interval"])) for c in audit["classes"]]
    point = tuple(F(c["recent"]["rate"]) for c in audit["classes"])
    # Once the true class is fixed the report contains no additional information
    # about other independent gates. Price each physical state only once.
    conditional, mass, arrivals = {}, {}, {}
    for v in values:
        group = [(w, m) for w,m in states if w[p["gate"]] == v]
        mass[v] = sum(m for w,m in group)
        conditional[v] = {k:lo for k,(lo,hi) in menu(t, group, when, held, paid).items()}
        arrivals[v] = {}
        for key in actions:
            route = check_route(t, key, when, held)
            if route:
                end = [(max(when, ready(t,w)) + sum(e["minutes"] for e in route), m) for w,m in group]
                arrivals[v][key] = (min(x for x,m in end), max(x for x,m in end),
                                    sum(m for x,m in end if x<=t["order"]["due"])/mass[v])

    q = F(*p["response"])
    failure = F(miss["net"][0])

    def distribution(rates, observed):
        return {v:mass[v]*(r if v==observed else 1-r) for v,r in zip(values,rates)}

    def ontime(mapping, rates):
        return sum(weight*conditional[v][key] for report,key in zip(values,mapping)
                   for v,weight in distribution(rates,report).items())

    # Expected payoff is affine in the two conditional accuracies. The worst
    # and best possible values are attained at corners, without independence of estimates.
    corners = list(product(*limits))
    plans = []
    for mapping in product(actions, repeat=2):
        hit = [ontime(mapping, rates) for rates in corners]
        low, high = min(hit), max(hit)
        forecast = [q*x + (1-q)*failure for x in (low,high)]
        plans.append(dict(mapping=list(mapping), on_time=fmt((low,high)), net=fmt(forecast),
                          estimate=str(q*ontime(mapping,point)+(1-q)*failure)))
    safest = min(plans,key=lambda item:(-F(item["net"][0]),len(set(item["mapping"])),
                 [(k!="stop",k!="local",k) for k in item["mapping"]]))
    parts = []
    for report, key in zip(values,safest["mapping"]):
        weights = [distribution(c,report) for c in corners]
        weights = [d for d in weights if sum(d.values())]
        possible = [v for v in values if any(d[v] for d in weights)]
        def bounds(fn):
            outcomes = [sum(fn(v)*d[v] for v in values)/sum(d.values()) for d in weights]
            return fmt((min(outcomes),max(outcomes)))
        alternatives = {k:bounds(lambda v:conditional[v][k]) for k in actions}
        predicted = {k:dict(range_min=[min(arrivals[v][k][0] for v in possible),
                                       max(arrivals[v][k][1] for v in possible)],
                            p_on_time=bounds(lambda v:arrivals[v][k][2]))
                     for k in arrivals[values[0]]}
        parts.append(dict(observed=report, action=key, time=when, costs=costs, net=alternatives[key],
                          alternatives=alternatives, possible_actual=possible,
                          predicted_arrivals=predicted, falsified_by=[v for v in values if v!=report]))
    return dict(instrument=p["key"], field=p["gate"], hold=held, branches=parts,
                fallback=miss, timeout=timeout, silence="no update",
                changes=len(set(safest["mapping"]))>1, on_time=safest["on_time"],
                net=safest["net"], estimate=safest["estimate"], policy_bounds=plans,
                provenance=audit["pairs_digest"], report_order=values)


def certify(t,states,p,audit,readings,now):
    """One chance to certify the nominal portfolio by its joint economic risk.

    The nominated action map and hold are fixed by unaudited terms. Never search
    over certificates using observed residuals. Keep the full directional bounds.
    """
    base = [price(t,states,p,h) for h in (False,True)]
    eligible = [q for q in base if q and q["changes"]]
    if not eligible:
        return
    fixed = best(eligible)
    q = next((r for r in readings if r["instrument"]==p["key"] and r["hold"]==fixed["hold"]),None)
    if q is None:
        return
    mapping = [b["action"] for b in fixed["branches"]]
    item = next((m for m in q["policy_bounds"] if m["mapping"]==mapping),None)
    target = F(now["net"][0])+1
    if not item or not F(item["net"][0]) < target <= F(item["net"][1]):
        return
    # A deterministic rule that reverses the unmonitored signal is not assumed.
    if F(*p["reliability"]) != 1 or len(set(mapping))!=2:
        return
    risks=[]
    for i,report in enumerate(q["report_order"]):
        scores=fixed["branches"][i]["alternatives"]
        mass=sum(m for w,m in states if w[p["gate"]]==report)
        risks.append(F(*p["response"])*mass*(F(scores[mapping[i]][0])-F(scores[mapping[1-i]][0])))
    recent=[c["recent"] for c in audit["classes"]]
    witness=loss_test(tuple(c["n"] for c in recent),tuple(c["n"]-c["correct"] for c in recent),
                      tuple(risks), F(fixed["net"][0])-target)
    if not witness:
        return
    q["certificate"]=dict(witness,floor=str(target),mapping=mapping,nominal=fixed["net"][0])
    fraction = F(*p["response"])
    certified_hit = (target-(1-fraction)*F(q["fallback"]["net"][0]))/fraction
    item["on_time"] = [str(certified_hit), item["on_time"][1]]
    item["rectangular_net"]=item["net"]
    item["net"]=[str(target),item["net"][1]]
    if F(q["net"][0])<target:
        q.update(net=list(item["net"]), estimate=item["estimate"], changes=True,
                 on_time=item["on_time"])
        for branch,action in zip(q["branches"],mapping):
            branch.update(action=action, net=branch["alternatives"][action])


def best(plans):
    return min(plans, key=lambda x: (-F(x["net"][0]), x.get("time", 0),
               x.get("hold", False), x.get("instrument", "")))


def thresholds(t, states, now, readings):
    o = t["order"]
    out = {}
    for key in now["alternatives"]:
        if key in {"local", "stop"}:
            continue
        path = check_route(t, key, 0, False)
        minutes = sum(e["minutes"] for e in path)
        latest = o["due"] - minutes
        cost = sum(e["cost"] for e in path)
        outside = max(0, t["fallback"]["margin"]) if "local" in now["alternatives"] else 0
        # For a max-plus network a gate must fit every downstream path.
        offsets = {k:{k:0} for k in t["gates"]}
        for step in t["steps"]:
            bound = {}
            for node in step["needs"]:
                for g, d in offsets[node].items():
                    bound[g] = max(bound.get(g, 0), d + step["minutes"])
            offsets[step["node"]] = bound
        critical = {g:latest-d for g,d in offsets[t["steps"][-1]["node"]].items()}
        times = [ready(t, w) for w,p in states]
        out[key] = dict(latest_ready=latest, latest_gate=critical, slack=[latest-max(times), latest-min(times)],
                        cost=cost, p_beat_outside=str(F(outside+cost, o["reward"])) if o["reward"] else None,
                        margin_by_party={e["key"]:e["cost"]-e["floor"] for e in path},
                        constructed=len(path)>1, invalid_if=["cutoff", "capacity", "consent", "floor", "qualification"])
    for q in readings:
        lo = F(q["on_time"][0])
        miss = F(q["fallback"]["net"][0])
        q["min_response_to_beat_now"] = (str((F(now["net"][0])-miss)/(lo-miss)) if lo>miss else None)
    return out


def plan(rows, *, allow_read=True):
    raw, refs = contract(rows)
    t = validate(raw)
    audits = inspect(rows,t)
    states = list(worlds(t))
    deadline = t["order"]["book_by"]
    now = resolve(t, states, None, False, 0)
    wait = []
    for minute in range(1, deadline+1):
        for held in (False, True):
            alt = resolve(t, states, None, held, minute)
            if alt:
                wait.append(dict(alt, hold=held))
    readings, denied = [], {}
    for p in sorted(t["instruments"], key=lambda r:r["key"]):
        if not legal_read(t, p):
            denied[p["key"]] = "uncalibrated, reliability in [0,1]" if p.get("reliability") is None else "role, qualification or time"
            continue
        audit = audits.get(p["key"])
        if audit and not audit["usable"]:
            denied[p["key"]] = audit["reason"]
            continue
        for held in (False, True):
            costed = guarded_price(t,states,p,held,audit) if audit else price(t,states,p,held)
            if costed:
                readings.append(costed)
            else:
                denied[p["key"] + ("/held" if held else "/open")] = "spend ceiling"
        if audit:
            certify(t,states,p,audit,readings,now)
    limits = thresholds(t, states, now, readings)
    viable = [q for q in readings if q["changes"] and F(q["net"][0])>F(now["net"][0])]
    pick = best(viable) if viable and allow_read else None
    if pick:
        gate=t["gates"][pick["field"]]
        proposal = dict(kind="request", **pick,
                        question=f"At what minute is {gate['label']}? Read {pick['instrument']} for this lot.",
                        unit=gate["unit"], advantage= str(F(pick["net"][0])-F(now["net"][0])))
    else:
        proposal = dict(kind="act", **now)
    paths = {name: ("always late" if bounds["slack"][1]<0 else
                    "always on time" if bounds["slack"][0]>=0 else "depends on release")
             for name,bounds in limits.items()}
    result_plan = dict(evidence=digest(t), records=refs, proposal=proposal, now=now, waiting=wait,
                service_if_booked_now=paths,
                readings=readings, excluded=denied, switches=limits, deadline=deadline,
                due=t["order"]["due"], scenarios=len(states),
                criterion="max lower net in USD cents, ties favor immediate and reversible")

    if audits:
        result_plan.update(metrology=audits, evidence=digest([t,audits]))
        if pick and pick["instrument"] in t["permissions"].get("interlocks",{}):
            result_plan["preflight"] = dict(rule=t["permissions"]["interlocks"][pick["instrument"]],
                                            invalid="withdraw intent and exercise live option or stop")
    return result_plan


def decide(rows, before, answer=None):
    """Only a requested, authorized, on-time report can condition the registered choice."""
    require(encode(before) == encode(plan(rows)), "registration or evidence changed")
    q = before["proposal"]
    if q["kind"] == "act":
        return dict(action=q["action"], time=0, costs=q["costs"], status="immediate")
    t = contract(rows)[0]
    p = next(x for x in t["instruments"] if x["key"] == q["instrument"])
    failed = dict(q["fallback"], status="timeout or unverified", evidence=before["evidence"])
    if (not isinstance(answer, dict) or type(answer.get("minute")) is not int or
            not p["minutes"] <= answer["minute"] <= q["timeout"] or
            answer.get("from") != p["owner"] or answer.get("instrument") != p["key"] or
            answer.get("unit") != p["unit"] or type(answer.get("as_of")) is not int or answer.get("as_of") != 0 or
            answer.get("rights") != "planner" or type(answer.get("value")) is not int or
            answer["value"] not in t["gates"][q["field"]]["values"]):
        if answer is not None and "by_value" in p:
            # Corrupt input is not the absence event modeled by the instrument.
            return dict(resolve(t,list(worlds(t)),p,q["hold"],q["timeout"],True),
                        status="invalid receipt",evidence=before["evidence"])
        return failed
    if "audit" in p:
        guarded = q
        if answer["minute"] != p["minutes"]:
            # Reprice an unscheduled but still timely receipt, keeping the original hold.
            guarded = guarded_price(t,list(worlds(t)),dict(p,minutes=answer["minute"]),
                                    q["hold"],before["metrology"][p["key"]])
        if not guarded:
            return failed
        branch = next(b for b in guarded["branches"] if b["observed"]==answer["value"])
        return dict(branch,status="observed",evidence=before["evidence"],receipt=digest(answer))
    if "by_value" in p:
        index = t["gates"][q["field"]]["values"].index(answer["value"])
        require(p["by_value"][index][0] > 0, "observation contradicts model")
    matched = partitions(t,worlds(t),p)[answer["value"]]
    choice = resolve(t, matched, p, q["hold"], answer["minute"])
    if not choice:
        return failed
    return dict(choice, status="observed", evidence=before["evidence"], receipt=digest(answer))
