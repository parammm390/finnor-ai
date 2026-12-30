"""Fixed S8 interpreter. Establish the allowlist before touching a request."""
from datetime import date
import itertools
import math
from fractions import Fraction
import functools
import ctypes
import errno
import json
import os
import resource
import sys


def isolate():
    resource.setrlimit(resource.RLIMIT_AS, (64 << 20, 64 << 20))
    resource.setrlimit(resource.RLIMIT_CPU, (1, 1))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.restype = ctypes.c_void_p
    context = ctypes.c_void_p(lib.seccomp_init(0x00050000 | errno.EPERM))
    if not context or set(os.environ) - {"LC_CTYPE"}:
        raise RuntimeError("isolation unavailable")
    for name in b"read write exit exit_group brk mmap munmap mremap madvise futex clock_gettime rt_sigreturn".split():
        number = lib.seccomp_syscall_resolve_name(name)
        if number < 0 or lib.seccomp_rule_add(context, 0x7fff0000, number, 0) != 0:
            raise RuntimeError("invalid allowlist")
    if lib.seccomp_load(context) != 0:
        raise RuntimeError("isolation unavailable")



def calculate(code, values):
    stack = []
    for token in code:
        if isinstance(token, int):
            stack.append(values[token])
            continue
        b, a = stack.pop(), stack.pop()
        if token == "add":
            stack.append(a + b)
        elif token == "sub":
            stack.append(a - b)
        elif token == "mul":
            stack.append(a * b)
        elif token == "absdiff":
            stack.append(abs(a - b))
        elif token == "min":
            stack.append(min(a, b))
        elif token == "max":
            stack.append(max(a, b))
        else:
            raise ValueError("operator")
    if len(stack) != 1:
        raise ValueError("arity")
    return stack[0]


def induce(samples):
    # Enumerate all ordered full binary trees with each operand exactly once.
    # Group equivalent trees by a separate probe set. Refuse ambiguity.
    n = len(samples[0]["input"])
    if not 2 <= n <= 3 or not 3 <= len(samples) <= 12:
        raise ValueError("example budget")
    operators = ("add", "sub", "mul", "absdiff", "min", "max")
    probes = list(itertools.product((-3, 0, 2, 7), repeat=n))
    found, visited = {}, 0
    for args in itertools.permutations(range(n)):
        for ops in itertools.product(operators, repeat=n-1):
            a, b = args[:2]
            variants = [[a, b, ops[0]]] if n == 2 else [
                [a, b, ops[0], args[2], ops[1]], [a, b, args[2], ops[0], ops[1]]]
            for code in variants:
                visited += 1
                if not all(calculate(code, s["input"]) == s["output"] for s in samples):
                    continue
                signature = tuple(calculate(code, p) for p in probes)
                found.setdefault(signature, code)
    return {"visited": visited, "solutions": len(found),
            "program": next(iter(found.values())) if len(found) == 1 else []}


def successors(samples):
    """Bottom-up synthesis over the interpreter's closed integer language.

    Keep all partial expressions, including ones coinciding only on these
    observations. Discarding the latter can turn ambiguity into false proof.
    The two smaller levels include each read-once parent and every deletion.
    Extend only when none explains the observed residuals.
    """
    n = len(samples[0]["input"])
    if not 2 <= n <= 3 or not 6 <= len(samples) <= 12:
        raise ValueError("outcome budget")
    if any(len(s["input"]) != n for s in samples):
        raise ValueError("outcome width")
    ops = {"add": int.__add__, "sub": int.__sub__, "mul": int.__mul__,
           "absdiff": lambda a, b: abs(a-b), "min": min, "max": max}
    probes = list(itertools.product((-3, 0, 2, 7), repeat=n))
    best, solutions, visited = {}, {}, 0
    target = tuple(s["output"] for s in samples)

    def inspect(family, code, values):
        nonlocal visited
        visited += 1
        errors = [abs(a-b) for a, b in zip(values, target)]
        rank = (len(errors) - errors.count(0), sum(errors), len(code))
        if family not in best or rank < best[family][0]:
            best[family] = rank, code
        # Prefer a shortest consistent program. Among equally short fits
        # require agreement away from the observed inputs too.
        if rank[0] or solutions and len(code) > len(next(iter(solutions.values()))[1]):
            return
        # Two distinct signatures already veto the entire proposal.
        if len(solutions) >= 2:
            return
        signature = tuple(calculate(code, p) for p in probes)
        if signature not in solutions or len(code) < len(solutions[signature][1]):
            solutions[signature] = family, code

    leaves = [([i], tuple(s["input"][i] for s in samples), frozenset([i])) for i in range(n)]
    for code, values, _ in leaves:
        inspect("identity", code, values)
    levels = [leaves]
    for size in range(1, 4):
        if size == 3 and solutions:
            break
        level = []
        for left_size in range(size):
            right_size = size - 1 - left_size
            for i, (lhs, a, used) in enumerate(levels[left_size]):
                for j, (rhs, b, other) in enumerate(levels[right_size]):
                    fields = used | other
                    if len(fields) == size + 1:
                        kind = "parent" if len(fields) == n else "delete"
                    else:
                        kind = "reuse" if size < 3 else "balanced" if left_size == right_size else "nested"
                    for op, apply in ops.items():
                        # Skip only guaranteed commutative mirrors.
                        if op != "sub" and (left_size, i) > (right_size, j):
                            continue
                        code = lhs + rhs + [op]
                        values = tuple(map(apply, a, b))
                        inspect(kind, code, values)
                        if size < 3:
                            level.append((code, values, fields))
        levels.append(level)
    winner, code = next(iter(solutions.values())) if len(solutions) == 1 else (None, [])
    return {"visited": visited, "solutions": len(solutions), "winner": winner, "program": code,
            "rivals": [{"family": name, "program": candidate, "misses": score[0]}
                       for name, (score, candidate) in best.items()]}


def partition(train):
    # Prefer the fewest fields explaining every example. Ambiguity is a
    # refusal, including two perfectly correlated single-field explanations.
    width = len(train[0]["input"])
    if not 2 <= width <= 3 or not 3 <= len(train) <= 12:
        raise ValueError("partition budget")
    visited = 0
    for length in range(1, width + 1):
        solutions = []
        for indices in itertools.combinations(range(width), length):
            visited += 1
            entries = {}
            for sample in train:
                key = tuple(sample["input"][i] for i in indices)
                if entries.setdefault(key, sample["output"]) != sample["output"]:
                    break
            else:
                solutions.append({"indices": indices, "entries": list(entries.items())})
        if solutions:
            return {"visited": visited, "solutions": len(solutions),
                    "rule": solutions[0] if len(solutions) == 1 else None}
    raise ValueError("inconsistent demonstrations")


def analyze(frame):
    shape, bind = frame["shape"], frame["bindings"]
    rows, lookup = frame["records"], frame.get("lookup")
    if not 1 <= len(rows) <= 4096 or len(shape["program"]) > 7 or bool(lookup) != shape["join"]:
        raise ValueError("row or instruction budget")
    if lookup:
        key = lookup["key"]
        index = {item[key]: item for item in lookup["records"]}
        if len(index) != len(lookup["records"]):
            raise ValueError("ambiguous join")
        rows = [dict(r, **index[r[key]]) for r in rows]
    grouping = shape.get("partition")
    if grouping:
        rule = grouping["rule"]
        fields = [grouping["fields"][i] for i in rule["indices"]]
        categories = {tuple(k): v for k, v in rule["entries"]}
        if len(categories) != len(rule["entries"]):
            raise ValueError("nonfunctional rule")
    groups, matched = {}, 0
    for row in rows:
        if bind["filter"]:
            x = row[bind["filter"]["field"]]
            y = bind["filter"]["value"]
            if isinstance(x, str):
                x = x.lower()
            if not {"gt": x > y, "lt": x < y, "ge": x >= y, "le": x <= y, "eq": x == y}[shape["predicate"]]:
                continue
        matched += 1
        if shape.get("scalar"):
            group = "All"
        elif grouping:
            group = categories[tuple(row[k] for k in fields)]
        else:
            group = row[bind["group"]]
        value = 1 if shape["reduce"] == "count" else calculate(shape["program"], [row[c] for c in bind["fields"]])
        groups.setdefault(group, []).append(value)
    result = []
    for name, items in groups.items():
        op = shape["reduce"]
        num = min(items) if op == "min" else max(items) if op == "max" else sum(items)
        den = len(items) if op == "mean" else 1
        result.append({"group": name, "numerator": str(num), "denominator": den, "count": len(items)})
    result.sort(key=lambda item: item["group"].encode())
    if shape["order"]:
        def compare(a, b):
            d = int(a["numerator"]) * b["denominator"] - int(b["numerator"]) * a["denominator"]
            return -d if shape["order"] == "desc" else d
        result.sort(key=functools.cmp_to_key(compare))
        result = result[:bind["limit"]]
    if len(result) > 32:
        raise ValueError("group budget")
    return {"rows": result, "examined": len(rows), "matched": matched}


# Fixed typed graph. A planner incident specifies the available ports and
# requested output, never the edges. BFS chooses a shortest valid composition.
OPERATORS = {
    "net_scenarios": ({"states", "strategies", "risk"}, "payoffs"),
    "partition_signals": ({"signals", "states"}, "partitions"),
    "optimize_branches": ({"partitions", "payoffs", "risk"}, "tree"),
    "stress_forecast": ({"tree"}, "policy"),
    "screen_day": ({"projects", "common"}, "screened"),
    "price_projects": ({"screened"}, "margins"),
    "fit_vectors": ({"margins", "vectors"}, "frontier"),
    "stress_limits": ({"frontier"}, "allocation"),
    "intersect": ({"windows"}, "common"),
    "require_duration": ({"common", "alternatives"}, "eligible"),
    "maximize_net": ({"eligible", "alternatives"}, "choice"),
    "enforce_dates": ({"orders", "common"}, "eligible"),
    "pack": ({"eligible", "capacity"}, "now"),
    "repack": ({"eligible", "capacity", "test"}, "accepted"),
    "price_signal": ({"now", "accepted", "test"}, "value"),
    "require_permission": ({"value", "rights"}, "recommendation"),
}


def synthesize(problem):
    start = frozenset(problem["given"])
    seen = {start}
    queue = [(start, [])]
    for have, steps in queue:
        if problem["goal"] in have and steps:
            return {"steps": steps, "solutions": 1, "visited": len(seen)}
        for name, (needs, provides) in OPERATORS.items():
            after = have | {provides}
            if needs <= have and after not in seen and len(steps) < 8:
                seen.add(after)
                queue.append((after, steps + [name]))
                if len(seen) > 64:
                    raise ValueError("search budget")
    raise ValueError("unsupported primitive")


def intersect(record, horizon):
    windows = record.get("requirements", []) + ([horizon] if horizon else [])
    if not windows:
        return None
    return max(w["from"] for w in windows), min(w["through"] for w in windows)


def net(record):
    return record["contributionMinor"] - record["costMinor"]


def plan(ids=(), total=0, backup=False):
    return {"selected": list(ids), "netMinor": str(total), "usesBackup": backup}


def pack(facts, ranges, allow_move, policy):
    # Sparse dynamic programming by used capacity. The acceptance branch
    # keeps original terms available. A firm can always decline the move.
    limits = {c["day"]: c["units"] for c in facts["capacity"]}
    test, backup = facts["test"], facts["backup"]
    days = list(limits)
    available = int(policy["availableMinor"]) - (test["costMinor"] if allow_move else 0)
    if "backup" in policy["reserved"]:
        backup = None
    # Keep cash in the state key. A smaller margin at lower cost can
    # protect enough liquidity for a higher-value later combination.
    states = {((0,) * len(days), 0): (0, ())}
    for order in sorted(facts["orders"], key=lambda o: o["id"]):
        if order["id"] in policy["reserved"]:
            continue
        variants = [(order["day"], net(order))]
        if allow_move and order["id"] == test["orderId"]:
            variants.append((test["alternativeDay"], net(order) - test["discountMinor"]))
        window = ranges.get(order["id"])
        updated = states.copy()
        for day, value in variants:
            if not policy["horizon"]["from"] <= day <= policy["horizon"]["through"]:
                continue
            if window and not window[0] <= day <= window[1]:
                continue
            extra = backup["units"] if backup and backup["day"] == day else 0
            i = days.index(day)
            for (usage, cost), (total, chosen) in states.items():
                n = usage[i] + order["units"]
                if n > limits[day] + extra:
                    continue
                fee = backup["costMinor"] if usage[i] <= limits[day] < n else 0
                next_cost = cost + fee + order["costMinor"]
                if next_cost > available:
                    continue
                key = (usage[:i] + (n,) + usage[i+1:], next_cost)
                option = (total + value - fee, chosen + (order["id"],))
                old = updated.get(key)
                if old is None or score(option) < score(old):
                    updated[key] = option
        states = updated
    (usage, cost), (total, chosen) = min(states.items(), key=lambda kv: (-kv[1][0], kv[0][1], len(kv[1][1]), kv[1][1]))
    return plan(chosen, total, any(n > limits[d] for n, d in zip(usage, days))), cost


def score(option):
    total, ids = option
    return -total, len(ids), ids


def fit_vectors(margins, resources, cash):
    # At most 2**16 subsets. All consumptions are nonnegative, so two
    # simultaneous overruns cannot be repaired by adding another project.
    limits = [r["units"] for r in resources]
    remaining = [0] * (len(margins) + 1)
    for i in range(len(margins) - 1, -1, -1):
        remaining[i] = remaining[i + 1] + max(0, margins[i][1])
    usage = [0] * len(limits)
    best, second, stretch, slack = None, None, None, None

    def extend(start, chosen, total, spend):
        nonlocal best, second, stretch, slack
        rank = (-total, spend, len(chosen), chosen)
        excess = None
        for j, n in enumerate(usage):
            if n > limits[j]:
                if excess is not None:
                    return
                excess = (j, n - limits[j])
        if excess is not None:
            if stretch is None or rank < stretch[0]:
                stretch = rank, excess
        elif best is None or rank < best:
            second, best = best, rank
            slack = [{"id": r["id"], "units": cap - n}
                     for r, cap, n in zip(resources, limits, usage)]
        elif second is None or rank < second:
            second = rank
        for i in range(start, len(margins)):
            if second and total + remaining[i] < -second[0]:
                break
            project, value = margins[i]
            cost = spend + project["costMinor"]
            if cost > cash:
                continue
            for j, n in enumerate(project["uses"]):
                usage[j] += n
            extend(i + 1, chosen + (project["id"],), total + value, cost)
            for j, n in enumerate(project["uses"]):
                usage[j] -= n

    extend(0, (), 0, 0)
    return best, second, stretch, slack


def stress_limits(frontier, facts):
    best, second, stretch, slack = frontier
    expansion = None
    if stretch and stretch[0][0] < best[0]:
        rival, (index, extra) = stretch
        expansion = {"resource": facts["resources"][index]["id"], "extra": extra,
                     "proposal": plan(rival[3], -rival[0]),
                     "upsideBeforeFeeMinor": str(best[0] - rival[0])}
    return {"day": facts["day"], "remaining": slack, "expansion": expansion,
            "runnerUp": plan(second[3], -second[0]) if second else None}


def price_scenarios(facts, mandate):
    # Terms are available now through their inclusive expiry. A decision
    # never depends on the true state except through the observed signals.
    day = date.fromisoformat(facts["day"]).toordinal()
    end = date.fromisoformat(mandate["horizon"]["through"]).toordinal()
    if not mandate["horizon"]["from"] <= facts["day"] <= mandate["horizon"]["through"]:
        raise ValueError("stale opportunity")
    cap = min(facts["cashLimitMinor"], int(mandate["availableMinor"]))
    ids = tuple(range(len(facts["states"])))
    acts = [(a["id"], a["costMinor"], date.fromisoformat(a["expiresOn"]).toordinal(),
             tuple(n - a["costMinor"] for n in a["contributionMinor"]))
            for a in facts["strategies"]]
    return day, end, cap, ids, acts


def partition_signals(facts):
    return [(p, frozenset(i for i, s in enumerate(facts["states"]) if s["id"] in p["yes"]))
            for p in facts["probes"]]


def optimize_branches(facts, mandate, priced, signals):
    today, end, cap, ids, acts = priced
    weights = [s["weightBps"] for s in facts["states"]]
    block = {}
    floor, reserved = facts["floorMinor"], mandate["reserved"]

    def rank(p):
        return -p["value"], p["tests"], p["capital"], p["key"]

    # Sufficient statistics are the support of the posterior, elapsed time,
    # fees paid and observations left. A used signal is constant throughout
    # every descendant. A second purchase therefore cannot split it again.
    @functools.lru_cache(None)
    def solve(group, day, fees, remaining):
        mass = sum(weights[i] for i in group)
        choices = []
        root = group == ids and remaining == len(signals)
        for name, price, expiry, gains in [(None, 0, end, (0,)*len(ids))] + acts:
            why = ("RESERVED" if name in reserved else "EXPIRED" if day > expiry else
                   "CASH" if fees + price > cap else
                   "DOWNSIDE" if any(gains[i] - fees < floor for i in group) else None)
            if why:
                if root and name:
                    block[name] = why
                continue
            payoff = {i: gains[i] - fees for i in group}
            total = sum(weights[i]*v for i, v in payoff.items())
            node = {"id": name, "kind": "ACT" if name else "ABSTAIN", "day": date.fromordinal(day).isoformat(),
                    "costMinor": price, "weightBps": mass, "score": str(total), "path": ""}
            choices.append(dict(value=total, capital=(fees+price)*mass, peak=fees+price, tests=0,
                                key="A"+(name or "")+"!", nodes=[node], payoff=payoff))
        fallback = min(choices, key=rank, default=None)
        if not remaining:
            return sorted(choices, key=rank)
        for p, positive in signals:
            name, price = p["id"], p["feeMinor"]
            delivery = day + p["delayDays"]
            yes = tuple(i for i in group if i in positive)
            no = tuple(i for i in group if i not in positive)
            why = ("RESERVED" if "test" in reserved or name in reserved else
                   "EXPIRED" if delivery > end else "CASH" if fees + price > cap else
                   "NO_INFORMATION" if not yes or not no else None)
            if not why:
                left = solve(yes, delivery, fees+price, remaining-1)
                right = solve(no, delivery, fees+price, remaining-1)
                if not left or not right:
                    why = "NO_SAFE_BRANCH"
            if why:
                if root:
                    block[name] = why
                continue
            a, b = left[0], right[0]
            total = a["value"] + b["value"]
            node = {"id": name, "kind": "TEST", "day": date.fromordinal(day).isoformat(),
                    "costMinor": price, "weightBps": mass, "score": str(total), "path": ""}
            if fallback:
                node.update(fallback=fallback["nodes"][0]["id"], gain=str(total-fallback["value"]))
            nodes = [node] + [dict(n, path=side+n["path"]) for side, child in (("Y", a), ("N", b))
                              for n in child["nodes"]]
            choices.append(dict(value=total, capital=a["capital"]+b["capital"], peak=max(a["peak"], b["peak"]),
                                tests=1+a["tests"]+b["tests"], key="T"+name+"!"+a["key"]+b["key"],
                                nodes=nodes, payoff={**a["payoff"], **b["payoff"]}))
        return sorted(choices, key=rank)

    ranked = solve(ids, today, 0, len(signals))
    now = solve(ids, today, 0, 0)[0]
    one = solve(ids, today, 0, 1)[0]
    perfect = sum(solve((i,), today, 0, 0)[0]["value"] for i in ids)
    return ranked, now, one, perfect, block, cap


def stress_forecast(facts, solution):
    ranked, now, one, perfect, block, cap = solution
    best, rival = ranked[0], ranked[1] if len(ranked) > 1 else None
    states = facts["states"]
    names = [s["id"] for s in states]
    worst = min(best["payoff"], key=lambda i: (best["payoff"][i], names[i]))
    losses = sum(s["weightBps"] for i, s in enumerate(states) if best["payoff"][i] < 0)
    reversal = None
    if rival:
        # Minimum whole basis points to move for the best different
        # first move to win strictly, holding both complete policies fixed.
        gaps = [best["payoff"][i] - rival["payoff"][i] for i in range(len(states))]
        to = min(range(len(states)), key=lambda i: (gaps[i], names[i]))
        if gaps[to] < 0:
            margin = best["value"] - rival["value"]
            sources = []
            for i in sorted(range(len(states)), key=lambda i: (-gaps[i], names[i])):
                if margin < 0:
                    break
                delta = gaps[i] - gaps[to]
                take = min(states[i]["weightBps"], margin//delta + 1)
                margin -= take*delta
                sources.append({"id": names[i], "bps": take})
            reversal = {"to": names[to], "from": sources, "shiftBps": sum(r["bps"] for r in sources)}

    def move(p):
        return {k: p["nodes"][0][k] for k in ("kind", "id", "score")}
    # Compact wire rows keep 19 nodes within the fixed 4 KiB pipe.
    # IDs only reference the checked input. Zero means stand aside.
    index = {x["id"]: i+1 for i, x in enumerate(facts["strategies"] + facts["probes"])}
    index[None] = 0
    nodes = [[n["path"], n["kind"], index[n["id"]], n["day"], n["weightBps"], n["costMinor"], n["score"]] +
             ([index[n["fallback"]], n["gain"]] if "gain" in n else []) for n in best["nodes"]]
    policy = {"nodes": nodes, "now": move(now), "oneTest": move(one),
              "rival": move(rival) if rival else None, "perfectScore": str(perfect),
              "downside": {"state": names[worst], "netMinor": str(best["payoff"][worst])},
              "lossBps": losses, "peakMinor": str(best["peak"]), "cashLimitMinor": cap,
              "floorMinor": facts["floorMinor"], "reversal": reversal, "currency": facts["currency"],
              "blocked": [{"id": k, "reason": block[k]} for k in sorted(block)],
              "verifiedCashMinor": None, "recognizedProfitMinor": None}
    count = len(states)
    return {"policy": policy, "examined": count, "matched": count,
            "rows": [{"group": "Expected net", "numerator": str(best["value"]), "denominator": 10000, "count": count}]}


def decide(frame):
    facts = frame["decision"]
    problem = frame["shape"]["decision"]
    policy = frame["bindings"].get("limits", {
        "horizon": {"from": "0001-01-01", "through": "9999-12-31"},
        "reserved": [], "availableMinor": 10**15,
    })
    period = policy["horizon"]
    have = set(problem["given"])
    if "states" in facts:
        if problem["goal"] != "policy" or "policy" in have:
            raise ValueError("policy goal")
        for step in problem["steps"]:
            needs, provides = OPERATORS[step]
            if not needs <= have or provides in have:
                raise ValueError("unbound port")
            have.add(provides)
            if step == "net_scenarios":
                priced = price_scenarios(facts, policy)
            elif step == "partition_signals":
                signals = partition_signals(facts)
            elif step == "optimize_branches":
                solution = optimize_branches(facts, policy, priced, signals)
            elif step == "stress_forecast":
                answer = stress_forecast(facts, solution)
            else:
                raise ValueError("invalid composition")
        if "policy" not in have:
            raise ValueError("incomplete solution")
        return answer
    records = facts.get("choices") or facts.get("orders") or facts["projects"]
    windows, eligible, rejected = {}, [], []
    spend = 0
    screened = records
    result = {"strongestRejected": None, "window": None, "test": None,
              "currency": facts["currency"], "verifiedCashMinor": None, "recognizedProfitMinor": None}
    for step in problem["steps"]:
        needs, provides = OPERATORS[step]
        if not needs <= have or provides in have:
            raise ValueError("unbound port")
        have.add(provides)
        if step == "intersect":
            common = {r["id"]: intersect(r, facts.get("horizon")) for r in records}
            if "choices" in facts:
                common = {k: (max(lo, period["from"]), min(hi, period["through"]))
                          for k, (lo, hi) in common.items()}
        elif step == "screen_day":
            day = facts["day"]
            screened = [r for r in records if not common[r["id"]] or
                        common[r["id"]][0] <= day <= common[r["id"]][1]]
        elif step == "price_projects":
            margins = [(p, net(p)) for p in sorted(screened, key=lambda p: p["id"])
                       if p["id"] not in policy["reserved"] and period["from"] <= facts["day"] <= period["through"]]
        elif step == "fit_vectors":
            reserve = frame["bindings"].get("reserve")
            resources = [dict(r) for r in facts["resources"]]
            if reserve:
                matches = [r for r in resources if r["id"] == reserve["id"]]
                if len(matches) != 1 or matches[0]["units"] < reserve["units"]:
                    raise ValueError("unavailable reserve")
                matches[0]["units"] -= reserve["units"]
            frontier = fit_vectors(margins, resources, int(policy["availableMinor"]))
            best = frontier[0]
            now, spend = plan(best[3], -best[0]), best[1]
        elif step == "stress_limits":
            result["allocation"] = stress_limits(frontier, facts)
            if reserve:
                result["allocation"]["protected"] = reserve
        elif step == "require_duration":
            for r in records:
                lo, hi = common[r["id"]]
                span = (date.fromisoformat(hi) - date.fromisoformat(lo)).days + 1
                if r["id"] in policy["reserved"]:
                    rejected.append((r, "RESERVED"))
                elif r["costMinor"] > int(policy["availableMinor"]):
                    rejected.append((r, "SPEND_LIMIT"))
                elif span >= r["durationDays"]:
                    eligible.append(r)
                else:
                    rejected.append((r, "NO_COMMON_WINDOW" if span <= 0 else "INSUFFICIENT_DURATION"))
        elif step == "maximize_net":
            ranked = sorted(eligible, key=lambda r: (-net(r), r["costMinor"], r["id"]))
            now = plan()
            if ranked and net(ranked[0]) > 0:
                winner = ranked.pop(0)
                now = plan([winner["id"]], net(winner))
                lo, hi = common[winner["id"]]
                result["window"] = {"from": lo, "through": hi}
                spend = winner["costMinor"]
                fallback = plan([ranked[0]["id"]], net(ranked[0])) if ranked and net(ranked[0]) > 0 else plan()
                span = (date.fromisoformat(hi) - date.fromisoformat(lo)).days + 1
                result["contingency"] = {"fallback": fallback, "lostMinor": str(net(winner) - int(fallback["netMinor"])),
                                         "slackDays": span - winner["durationDays"]}
            rejected.extend((r, "DOMINATED") for r in ranked)
            if rejected:
                r, reason = min(rejected, key=lambda item: (-net(item[0]), item[0]["costMinor"], item[0]["id"]))
                lo, hi = common[r["id"]]
                result["strongestRejected"] = {
                    "id": r["id"], "netMinor": str(net(r)), "reason": reason,
                    "latestStart": lo, "earliestEnd": hi, "requiredDays": r["durationDays"],
                }
        elif step == "enforce_dates":
            windows = common
        elif step == "pack":
            now, spend = pack(facts, windows, False, policy)
        elif step == "repack":
            accepted, _ = pack(facts, windows, True, policy)
        elif step == "price_signal":
            test = facts["test"]
            gain = int(accepted["netMinor"]) - int(now["netMinor"])
            if gain == 0:
                accepted = now
            delta = gain * test["probabilityBps"] - test["costMinor"] * 10000
            value = int(now["netMinor"]) * 10000 + delta
        elif step == "require_permission":
            if "test" in policy["reserved"]:
                result["testBlocked"] = "RESERVED"
                continue
            if not period["from"] <= test["alternativeDay"] <= period["through"]:
                result["testBlocked"] = "OUTSIDE_PERIOD"
                continue
            if spend + test["costMinor"] > int(policy["availableMinor"]):
                result["testBlocked"] = "FALLBACK_AT_RISK"
                continue
            contact = frame["bindings"]["contactEligible"]
            result["test"] = {
                "orderId": test["orderId"], "alternativeDay": test["alternativeDay"],
                "discountMinor": test["discountMinor"],
                "accepted": accepted, "declined": now, "costMinor": test["costMinor"],
                "probabilityBps": test["probabilityBps"], "contactEligible": contact,
                "expectedMinor": {"numerator": str(value), "denominator": 10000},
                "improvementMinor": {"numerator": str(delta), "denominator": 10000},
                "breakEven": {"numerator": str(test["costMinor"]), "denominator": str(gain)} if gain else None,
            }
            if delta > 0:
                result["recommendation"] = "TEST" if contact else "REQUEST_AUTHORITY"
    if problem["goal"] not in have:
        raise ValueError("no solution")
    result["bestNow"] = now
    result["outlayMinor"] = str(spend)
    result.setdefault("recommendation", "ACT" if now["selected"] else "ABSTAIN")
    return {"examined": len(records), "matched": len(eligible) if "choices" in facts else len(records),
            "rows": [{"group": "Best now", "numerator": now["netMinor"], "denominator": 1, "count": len(records)}],
            "decision": result}


def margin_value(program, x):
    values = [1, *x]
    value = sum(c * values[i] * values[j] for c, i, j in program["terms"])
    if "hinge" in program:
        axis, knot, weight = program["hinge"]
        value += weight * max(0, values[axis] - knot)
    return Fraction(value, program["scale"])


def solve_margin(points, columns):
    """Identify the coefficients from independent pivots, never fit a label per row."""
    pivots = {}
    for x, y in points:
        values = [1, *x]
        row = [Fraction(values[i] * values[j]) for i, j in columns] + [Fraction(y)]
        for i in range(len(columns)):
            if not row[i]:
                continue
            if i in pivots:
                scale = row[i]
                row = [a - b * scale for a, b in zip(row, pivots[i])]
            else:
                pivots[i] = [a / row[i] for a in row]
                break
        else:
            if row[-1]:
                return None
        if len(pivots) == len(columns):
            break
    if len(pivots) != len(columns):
        return None
    weights = [Fraction(0)] * len(columns)
    for i in reversed(range(len(columns))):
        row = pivots[i]
        weights[i] = row[-1] - sum(row[j] * weights[j] for j in range(i + 1, len(columns)))
    scale = math.lcm(*(c.denominator for c in weights))
    terms = [[int(c * scale), i, j] for c, (i, j) in zip(weights, columns) if c]
    if not 1 <= len(terms) <= 12 or scale > 10**6 or any(abs(c) > 10**9 for c, _, _ in terms):
        return None
    return {"terms": terms, "scale": scale}


def fit_bend(points, width, axis):
    """Identify one continuous rate change from two independently fitted tails.
    A single crossing of the two lines determines the knot, without trying
    cut points on reserve data or guessing a threshold from the domain.
    """
    ordered = sorted(points, key=lambda p: p[0][axis - 1])
    n = width + 3
    if len(ordered) < 2*n:
        return None
    columns = [(0, j) for j in range(width + 1)]
    left = solve_margin(ordered[:n], columns)
    right = solve_margin(ordered[-n:], columns)
    if not left or not right:
        return None
    def coefficients(model):
        return {j: Fraction(c, model["scale"]) for c, _, j in model["terms"]}
    a, b = coefficients(left), coefficients(right)
    diff = [b.get(j, 0) - a.get(j, 0) for j in range(width + 1)]
    if not diff[axis] or any(diff[j] for j in range(1, width+1) if j != axis):
        return None
    knot = -diff[0] / diff[axis]
    if knot.denominator != 1 or not ordered[n-1][0][axis-1] <= knot <= ordered[-n][0][axis-1]:
        return None
    unit = math.lcm(left["scale"], right["scale"])
    terms = [[c * (unit // left["scale"]), i, j] for c, i, j in left["terms"]]
    bend = int(diff[axis] * unit)
    if unit > 10**6 or abs(bend) > 10**9 or any(abs(t[0]) > 10**9 for t in terms):
        return None
    return {"terms": terms, "scale": unit, "hinge": [axis, int(knot), bend]}


def derive_margin(frame):
    # No source names, case IDs, validation rows, competing quotes or policy.
    # A previous result is a new *operand*. Its interactions can express a
    # different function at the same depth and with fewer unknown parameters.
    parent = frame.get("parent")
    rows = frame["rows"]
    n = len(rows[0]) - 1
    if not 1 <= n <= 6 or not 32 <= len(rows) <= 256:
        raise ValueError("margin budget")
    points = []
    for row in sorted(rows):
        if len(row) != n + 1:
            raise ValueError("margin width")
        x = row[:-1]
        if parent:
            x.append(margin_value(parent, x))
        points.append((x, row[-1]))
    linear = [(0, j) for j in range(n + 1)]
    if parent:
        spaces = [linear + [(i, n + 1) for i in range(n + 2)]]
    else:
        spaces = [linear, linear + list(itertools.combinations_with_replacement(range(1, n + 1), 2))]
    attempts = []
    for columns in spaces:
        if len(points) < 2 * (len(columns) + 2):
            continue
        attempts.append(len(columns))
        # Each disjoint half must identify the *same* program with excess
        # observations. A contradiction anywhere vetoes it, including tails.
        program = solve_margin(points[::2], columns)
        if not program or (parent and not any(j == n + 1 for _, _, j in program["terms"])):
            continue
        if any(margin_value(program, x) != y for x, y in points):
            continue
        if solve_margin(points[1::2], columns) == program:
            return {"attempts": attempts, "program": program}
    if not parent:
        for axis in range(1, n+1):
            attempts.append(n+3)
            program = fit_bend(points[::2], n, axis)
            if program and program == fit_bend(points[1::2], n, axis):
                if all(margin_value(program, x) == y for x, y in points):
                    return {"attempts": attempts, "program": program}
    return {"attempts": attempts, "program": None}


def predict_margin(frame):
    # Inputs only. Reprice and apply support tests in the external checker.
    if len(frame["vectors"]) > 256:
        raise ValueError("replay budget")
    parent = frame.get("parent")
    result = []
    for x in frame["vectors"]:
        if parent:
            x = [*x, margin_value(parent, x)]
        value = margin_value(frame["program"], x)
        result.append("+" if value > 0 else "-" if value < 0 else "0")
    return "".join(result)


def interpret(frame):
    if frame.get("kind") == "derive_margin":
        return derive_margin(frame)
    if frame.get("kind") == "predict_margin":
        return predict_margin(frame)
    if frame.get("kind") == "synthesize":
        return synthesize(frame["problem"])
    if frame.get("kind") == "analyze" and "decision" in frame:
        return decide(frame)
    if frame.get("kind") == "partition":
        return partition(frame["train"])
    if frame.get("kind") == "successors":
        return successors(frame["train"])
    if frame.get("kind") == "induce":
        return induce(frame["train"])
    if frame.get("kind") == "analyze":
        return analyze(frame)
    result = {"subjectRef": frame["subject"], "title": frame["title"], "schedule": None}
    program = frame["program"]
    if program is not None:
        rows = frame["terms"]["rows"]
        if not 2 <= len(rows) <= 16:
            raise ValueError("row budget")
        lo, lshift = program["from"]
        hi, hshift = program["before"]
        rate, multiplier = program["bps"]
        schedule = sorted(((row[lo] + lshift, row[hi] + hshift, row[rate] * multiplier)
                           for row in rows), key=lambda item: item[0])
        prior = None
        for start, end, bps in schedule:
            if not 0 <= start < end <= 10**9 or not 0 <= bps <= 10000 or prior is not None and prior != start:
                raise ValueError("invalid interval")
            prior = end
        result["schedule"] = [{"from": a, "before": b, "bps": c} for a, b, c in schedule]
    return result


# Never let the supervisor deserialize or even read the payload. FD 3
# carries a single constant wake byte. stdin is consumed in a disposable
# child. No fork, wait or control pipe is available to the interpreter.
framed = sys.argv[1:] == ["--fork"]
if framed:
    import signal
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    while True:
        if os.read(3, 1) != b"!":
            os._exit(0)
        pid = os.fork()
        if pid == 0:
            signal.signal(signal.SIGTERM, signal.SIG_DFL)
            os.close(3)
            break
        _, status = os.waitpid(pid, 0)
        if status != 0:
            os._exit(1)
        os.write(1, b"\n")

isolate()
try:
    data = bytearray()
    while chunk := os.read(0, 196609 - len(data)):
        data.extend(chunk)
        if framed and data.endswith(b"\n"):
            data.pop()
            break
        if len(data) > 196608:
            raise ValueError("input bound")
    if framed and not chunk:
        raise ValueError("truncated frame")
    frame = json.loads(data)
    if len(data) > 4096 and frame.get("kind") not in ("analyze", "derive_margin", "predict_margin"):
        raise ValueError("frame size")
    encoded = json.dumps(interpret(frame), ensure_ascii=False, separators=(",", ":")).encode()
    if len(encoded) > 4096:
        raise ValueError("output bound")
    os.write(1, encoded)
except (ValueError, KeyError, IndexError, TypeError, OverflowError):
    os.write(1, b'null')
os._exit(0)
