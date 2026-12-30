"""Predeclared, two-window measurement audits with independent physical witnesses.

A window is a census of scheduled past trials, never a sample conditional on shipment.
Only native, readable records can attest a duration. No accuracy label is consumed.
"""
from collections import defaultdict
from fractions import Fraction as F
from functools import lru_cache
from math import comb

from .records import Invalid, digest, project, require, whole

RESOLUTION = 10_000
TAIL = 8
DENOMINATOR = 500  # Twelve tails use 0.024. One economic test uses 0.025.
SCALE = {"min": 60_000, "s": 1000, "ms": 1}


@lru_cache(maxsize=512)
def lower(count, total):
    """Outward-rounded exact binomial lower confidence endpoint, integer arithmetic."""
    if not count:
        return 0
    lo, hi = 0, RESOLUTION
    coefficients = [(k, comb(total, k)) for k in range(count, total + 1)]
    target = RESOLUTION ** total
    while hi - lo > 1:
        mid = (lo + hi) // 2
        tail = sum(c * mid**k * (RESOLUTION-mid)**(total-k) for k, c in coefficients)
        if tail * DENOMINATOR <= target:
            lo = mid
        else:
            hi = mid
    return lo


def summarize(tokens):
    hits, total = sum(tokens), len(tokens)
    require(total >= TAIL * 2, "insufficient coverage of one physical state")
    return dict(correct=hits, n=total, rate=str(F(hits, total)),
                interval=[str(F(lower(hits, total), RESOLUTION)),
                          str(1-F(lower(total-hits, total), RESOLUTION))])


def terminal_cluster(tokens, length=TAIL):
    """Exact conditional chance of at least this many errors in the last fixed group."""
    hits, total = sum(tokens), len(tokens)
    misses = length - sum(tokens[-length:])
    count = sum(comb(total-hits, k) * comb(hits, length-k)
                for k in range(misses, length+1))
    return dict(errors=misses, n=length, p=str(F(count, comb(total, length))))


def _duration(row, start, source, protocol, values, native):
    require(row["at"] == start and row["source"] == source and
            row["unit"] == protocol["units"][source], "capture time, source or unit mismatch")
    require(not row["parents"] and row["roots"] == [source], "derived reference")
    require(row["uncertainty"] == "recorded", "unverified measurement")
    raw = whole(row["value"])
    measure = F(raw*SCALE[row["unit"]], SCALE["min"])
    require(measure in values, "out-of-range physical observation")
    visible = row["seen"]["planner"]
    require(type(visible) is int and visible >= start + (measure if native else 0),
            "observation predates measurement")
    return int(measure)


def _lineage(config, name, path=()):
    require(name not in path, "dependency cycle")
    direct = config["dependencies"][name]
    require(isinstance(direct,list) and direct and all(type(d) is str and d for d in direct),
            "incomplete dependency register")
    roots = set(direct) | {name}
    for upstream in direct:
        if upstream in config["dependencies"]:
            roots.update(_lineage(config,upstream,path+(name,)))
    return roots


def _audit(t, p, registry, index, sources, now, output):
    name = p["audit"]
    require(len(registry[name]) == 1, "missing or conflicting audit charter")
    charter = registry[name][0]
    config = charter["value"]
    require(not charter["parents"] and charter["source"] == t["permissions"]["metrology"]
            and charter["rev"] == 1 and charter["replaces"] is None, "untrusted audit charter")
    require(config["instrument"] == p["key"] and config["gate"] == p["gate"], "scope mismatch")
    require(config["sampling"] == "scheduled" and config["unit"] == p["unit"] == "min",
            "unsupported sampling or unit")
    values = sorted(t["gates"][p["gate"]]["values"])
    require(len(values) == 2 and all(x["weights"] for x in t["gates"].values())
            and "by_value" not in p and p["response"] is not None,
            "need binary states, fixed response and supported weights")
    first, distance = config["start"], whole(config["spacing"], 1)
    size = whole(config["block"], 2*TAIL)
    require(type(first) is int and type(charter["at"]) is int and
            charter["at"] <= charter["seen"]["planner"] < first, "retrospective audit charter")
    last = first + (2*size-1)*distance
    require(distance > max(values) and last + max(values) <= 0, "overlapping or unfinished trials")
    require(now-last <= whole(config["max_age"]) and
            t["order"]["book_by"]-last <= config["max_age"], "expired measurement window")
    witnesses = config["witnesses"]
    require(len(witnesses) == 2 and len(set(witnesses)) == 2, "need two references")
    channels = [p["owner"], *witnesses]
    # Registry describes actual hardware provenance, including upstream clocks and calibration.
    taken = set()
    independent = []
    for source in [*channels, *sorted(sources), charter["source"]]:
        family = _lineage(config, source)
        if source in witnesses:
            require(not taken.intersection(family), "shared witness dependency")
            independent.append(family)
        else:
            require(all(g.isdisjoint(family) for g in independent), "shared calibration dependency")
        taken.update(family)
    output.update(charter=charter["id"], scheduled=size*2, witnesses=witnesses,
                  record_digest=digest(charter), accepted=0, last_start=last)
    originals_used=[]
    evidence, blocks = [], [{v:[] for v in values} for _ in range(2)]
    for i in range(size*2):
        start = first + distance*i
        slot = f"{name}/{i}"
        trio = []
        for source in channels:
            originals = index[slot, source]
            require(len(originals) == 1, "missing, copied or conflicting native record at "+slot)
            row = originals[0]
            trio.append(row)
        originals_used.extend(trio)
        measured = [_duration(row, start, src, config, values, j>0)
                    for j,(row,src) in enumerate(zip(trio,channels))]
        reported, left, right = measured
        require(left == right, "independent witnesses disagree at "+slot)
        blocks[int(i>=size)][left].append(reported == left)
        evidence.append([slot, [r["id"] for r in trio], reported, left])
        output["accepted"] += 1
    # Commit all accepted values and source identifiers, including revisions.
    output.update(originals_digest=digest(originals_used), pairs_digest=digest(evidence), errors=[x for x in evidence if x[2]!=x[3]])
    findings, degraded, cluster = [], False, False
    for value in values:
        old, current = (summarize(block[value]) for block in blocks)
        recent = terminal_cluster(blocks[1][value])
        half = terminal_cluster(blocks[1][value],len(blocks[1][value])//2)
        changed = F(current["interval"][1]) < F(old["interval"][0])
        degraded |= changed
        cluster |= min(F(recent["p"]), F(half["p"])) <= F(1,DENOMINATOR)
        findings.append(dict(state=value, prior=old, recent=current, decline=changed, tail=recent, half=half))
    output.update(classes=findings, decline=degraded, cluster=cluster,
                  status="unstable" if cluster else "drift" if degraded else "within bounds",
                  usable=not cluster, family_error="49/1000")
    if cluster:
        output["reason"] = "recent concentration of errors invalidates a stationary forecast"


def inspect(rows, t, now=0):
    monitored = [p for p in t["instruments"] if "audit" in p]
    if not monitored:
        return {}
    visible = project(rows, "planner", now, now)["rows"]
    registry, index, sources = defaultdict(list), defaultdict(list), set()
    for row in visible:
        if row["field"] == "audit_protocol":
            registry[row["subject"]].append(row)
        elif row["field"] == "duration" and not row["parents"]:
            index[row["subject"], row["source"]].append(row)
        elif row["field"] == "instruments" and row["subject"] == "lot":
            sources.update(row["roots"])
    results = {}
    for p in monitored:
        out = dict(declared=p.get("reliability"), protocol=p["audit"], usable=False)
        try:
            _audit(t,p,registry,index,sources,now,out)
        except (Invalid, KeyError, TypeError, IndexError) as exc:
            out.update(status="insufficient", reason=str(exc))
        results[p["key"]] = out
    return results


def _binomial_mass(n, p):
    a, b = p.numerator, p.denominator-p.numerator
    return [comb(n,i)*a**i*b**(n-i) for i in range(n+1)]


@lru_cache(maxsize=128)
def loss_test(totals, errors, stakes, budget):
    """Reject expected loss >= budget at 1/40 for ONE pre-fixed policy.

    Under the null, the chance of observing a loss this small decreases in each
    error probability. The least favorable rates lie on the boundary. Cover its
    entire line segment with rectangles, bounding each at its lower-left corner.
    """
    m,n = totals
    x,y = stakes
    if min(x,y,budget)<=0 or budget>=x+y:
        return None
    observed=x*errors[0]/m + y*errors[1]/n
    if observed >= budget:
        return None
    cut=[min(n, (observed-x*i/m)*n//y) for i in range(m+1)]
    start, end = max(F(0),(budget-y)/x), min(F(1),budget/x)
    stack, proof = [(start,end,0)],[]
    while stack:
        left,right,depth=stack.pop()
        other=(budget-x*right)/y
        a,b=_binomial_mass(m,left),_binomial_mass(n,other)
        for j in range(1,n+1):
            b[j] += b[j-1]
        count=sum(a[i]*b[max_j] for i,max_j in enumerate(cut) if max_j>=0)
        den=left.denominator**m * other.denominator**n
        if count*40 <= den:
            proof.append([str(left),str(right),(count*1_000_000+den-1)//den])
        elif depth>=12 or len(proof)>1024:
            return None  # unresolved numerical cover cannot justify an upgrade
        else:
            mid=(left+right)/2
            stack.extend([(mid,right,depth+1),(left,mid,depth+1)])
    return dict(stakes=list(map(str,stakes)),budget=str(budget),observed=str(observed),
                alpha="1/40",cover=proof,bound_ppm=max(x[2] for x in proof))


def physical_check(t, sensor, active_rows, event, load, minute, report, gate_limit):
    """A native occupancy event gives a lower bound, never a release prediction."""
    spec=t["permissions"]["interlocks"][sensor["key"]]
    info=dict(gate=sensor["gate"], reported=report, latest=gate_limit, permit=False)
    try:
        require(isinstance(event,dict),"missing current physical record")
        allowed=project([event],"planner",minute,minute)["rows"]
        require(len(allowed)==1,"ineligible current physical record")
        r=allowed[0]
        require(not r["parents"] and r["source"]==spec["source"] and r["subject"]==load
                and r["field"]=="engaged_since" and r["unit"]=="min" and
                r["at"]==minute==r["seen"]["planner"] and r["uncertainty"]=="recorded" and
                r["rev"]==1 and not r["replaces"] and type(r["value"]) is int and
                r["value"]<=minute, "unmatched or stale occupancy event")
        charter,=[x for x in active_rows if x["field"]=="audit_protocol" and x["subject"]==sensor["audit"]]
        deps=charter["value"]["dependencies"]
        prior=set(deps).union(*map(set,deps.values()))
        require(isinstance(spec["dependencies"],list) and spec["dependencies"] and prior.isdisjoint({r["source"],*spec["dependencies"]}),
                "shared occupancy dependency")
        require(type(report) is int and type(gate_limit) is int,"unresolved gate")
        earliest=r["value"]+whole(spec["minimum_dwell"],1)
        info.update(record=r, earliest=earliest)
        if earliest>gate_limit:
            info["reason"]="occupancy exceeds economic cutoff"
        elif earliest>report:
            info["reason"]="reported release physically impossible"
        else:
            info.update(permit=True,reason="no physical contradiction")
    except (ValueError, KeyError, TypeError) as exc:
        info["reason"]=str(exc)
    return info
