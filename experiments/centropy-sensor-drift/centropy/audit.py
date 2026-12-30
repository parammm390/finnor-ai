"""Evidence reconstruction with explicit limits on what can be inferred."""
from collections import defaultdict
from .records import project, require, encode


def reconstruct(records, now):
    view = project(records, "auditor", now, now)
    events = defaultdict(lambda: defaultdict(list))
    for r in view["rows"]:
        events[r["subject"]][r["field"]].append(r)
    policy, roster = events["site"]["policy"], events["team"]["roster"]
    require(len(policy) == len(roster) == 1, "ambiguous site policy or roster")
    roles, controls = roster[0]["value"], policy[0]["value"]
    changes, work, contradictions = [], [], []
    for job, data in sorted(events.items()):
        if not (data.get("dispatch") or data.get("posted") or data.get("queue")):
            continue
        for attr, group in sorted(data.items()):
            if attr not in ("proposal","posted","dispatch","queue") and len({encode(x["value"]) for x in group})>1:
                contradictions.append({"case":job,"field":attr,"ids":[x["id"] for x in group],
                                       "next":"request permitted original and control ledger"})
        queue, scans = data["queue"], data["dispatch"]
        first = min([r["at"] for r in scans], default=now)
        queued = any(r["at"] <= first for r in queue)
        terms, receipts = data["terms"], data["received"]
        linked = len(terms)==len(receipts)==len(scans)==1 and (
            terms[0]["value"]["order"] == scans[0]["value"]["order"] and
            receipts[0]["unit"]=="min" and set(receipts[0]["roots"]).isdisjoint(scans[0]["roots"]))
        consequence = None
        if linked:
            ontime = receipts[0]["value"] <= terms[0]["value"]["due"]
            expected = terms[0]["value"]["price"] if ontime else 0
            consequence = dict(on_time=ontime, contract_cents=expected,
                matches_posting=any(x["unit"]=="USD cent" and x["value"]==expected for x in data["posted"]),
                cash_claim=None, attributable_profit=None)
        work.append(dict(case=job, absent_at_dispatch=not queued, practice=[x["value"] for x in scans],
                    stated=controls["rule"], exceptions=[x["id"] for x in data["exception"]],
                    misconduct="undetermined", independent_consequence=consequence,
                    source_ids=sorted([x["id"] for group in data.values() for x in group]+[policy[0]["id"]])))
        decisions = sorted(data["proposal"], key=lambda r:(r["at"],r["id"]))
        for actor, role in roles.items():
            if role != "expert":
                continue
            seq = [x for x in decisions if x["value"]["actor"]==actor]
            flips = [(a,b) for a,b in zip(seq,seq[1:]) if a["value"]["action"]!=b["value"]["action"]]
            if not flips:
                continue
            previous, last = flips[-1]
            require(previous["at"] < last["at"], "ambiguous decision time")
            cue_id = last["value"]["cue"]
            visible = {x["id"]:x for x in project(records, actor, last["at"], last["at"])["rows"]}
            cue = visible.get(cue_id)
            if not cue or cue["subject"]!=job:
                changes.append(dict(case=job, verified=False, reason="cue unavailable"))
                continue
            other = [x["id"] for x in data[cue["field"]] if x["value"]==cue["value"] and
                     x["unit"] == cue["unit"] and set(x["roots"]).isdisjoint(cue["roots"])]
            missed = []
            for n in decisions:
                person = n["value"]["actor"]
                if roles.get(person)=="novice" and n["at"]<=last["at"] and n["value"]["action"]!=last["value"]["action"]:
                    had = any(x["id"]==cue_id for x in project(records, person, n["at"], n["at"])["rows"])
                    missed.append(dict(record=n["id"], cited=n["value"]["cue"], cue_visible=had))
            changes.append(dict(case=job, before=previous["value"]["action"], after=last["value"]["action"],
                         cue=cue_id, observed=cue["value"], unit=cue["unit"], limit=controls["limits"].get(cue["field"]),
                         veto=controls["veto"], verified=bool(other), corroboration=other, novice=missed,
                         sources=[roster[0]["id"], policy[0]["id"],previous["id"],last["id"],cue_id]+other))
    return dict(work=work, changes=changes, conflicts=contradictions, quarantine=view["quarantine"],
                superseded=view["superseded"], lineage={r["id"]:r["roots"] for r in view["rows"]})
