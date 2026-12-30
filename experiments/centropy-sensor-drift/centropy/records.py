"""Role-specific, bitemporal projection. No inference from file names or input order."""
from hashlib import sha256
from json import dumps


class Invalid(ValueError):
    pass


def require(ok, reason):
    if not ok:
        raise Invalid(reason)


def whole(n, minimum=0):
    require(type(n) is int and n >= minimum, f"expected integer >= {minimum}")
    return n


def encode(x):
    return dumps(x, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(x):
    return sha256(encode(x).encode()).hexdigest()


def project(rows, role, now, at):
    """Return only readable versions. A later correction never rewrites an earlier view."""
    known, invalid = {}, []
    for r in rows:
        if (role not in r["rights"] or role not in r["seen"] or
                r["seen"][role] > now):
            continue
        if type(r["at"]) is not int:
            invalid.append([r["id"], "requires unambiguous time"])
            continue
        if r["at"] > at or (r.get("until") is not None and r["until"] <= at):
            continue
        require(r["id"] not in known, "duplicate record")
        known[r["id"]] = r
    removed = set()
    for r in known.values():
        old = r.get("replaces")
        if old in known:
            base = known[old]
            require((base["subject"], base["field"], base["source"], base["unit"]) ==
                    (r["subject"], r["field"], r["source"], r["unit"]) and
                    base["seen"][role] <= r["seen"][role] and base["rev"] < r["rev"],
                    "invalid revision")
            removed.add(old)
    def roots(key, path=()):
        require(key not in path, "lineage cycle")
        if key not in known or key in removed:
            return set()
        parents = known[key]["parents"]
        if not parents:
            return {known[key]["source"]}
        families = [roots(p, path+(key,)) for p in parents]
        if not all(families):
            return set()
        if len(parents)==1:
            ancestor, child = known[parents[0]], known[key]
            require(all(ancestor[k]==child[k] for k in ("field","subject","value","unit")),
                    "copy differs from original")
        return set().union(*families)
    active = []
    for key in sorted(set(known) - removed):
        sources = sorted(roots(key))
        if not sources:
            invalid.append([key, "missing or revised origin"])
            continue
        active.append(dict(known[key], roots=sources))
    return {"rows": active, "quarantine": sorted(invalid), "superseded": sorted(removed)}


def contract(rows):
    """Join on the common public work reference. Fail closed on disputed terms."""
    visible = project(rows, "planner", 0, 0)
    units = {"order":"min, lot, USD cent", "gates":"min", "steps":"min",
             "offers":"min, lot, USD cent","fallback":"min, USD cent","tariff":"USD cent, min",
             "instruments":"min, USD cent","permissions":"record","policy":"record"}
    terms, refs = {}, {}
    for r in visible["rows"]:
        if r["subject"] != "lot":
            continue
        key = r["field"]
        require(key not in units or units[key]==r["unit"],"unit mismatch")
        require(key not in terms or terms[key] == r["value"], "conflicting " + key)
        terms[key] = r["value"]
        refs.setdefault(key, []).append(r["id"])
    for key in ("policy", "order", "gates", "steps", "offers", "fallback",
                "tariff", "instruments", "permissions"):
        require(key in terms, "missing " + key)
    return terms, refs
