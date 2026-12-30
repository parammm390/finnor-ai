"""Offline check of exported claims, using no product modules."""
import csv
from fractions import Fraction as Q
from hashlib import sha256
import json
from pathlib import Path
import sys
from .economics import Examiner, ensure


def fingerprint(x):
    data=json.dumps(x,sort_keys=True,separators=(",",":"),allow_nan=False).encode()
    return sha256(data).hexdigest()


def lookup(obj,ref):
    for part in ref.split("/"):
        if isinstance(obj,list):
            obj=next(r for r in obj if r["id"]==part)
        else:
            obj=obj[part]
    return obj


def verify(folder):
    trace=json.loads((folder/"trace.json").read_text())
    control=json.loads((folder/"comparison.json").read_text())
    data=trace["records"]["public"]
    for c in trace["claims"]:
        for ref in c["refs"]:
            ensure(lookup(trace,ref) is not None,"missing source "+ref)
    b=trace["blind"]
    ensure(fingerprint(data["pair"])==b["public_sha256"],"input")
    ensure(b["before"]==trace["decisions"]["pair"],"different precommit")
    ensure({x["before_digest"] for x in b["branches"].values()}=={fingerprint(b["before"])},"unequal forks")
    ensure(b["noise"]==b["before"]["proposal"],"noise")
    for name,items in trace["operational"].items():
        if not isinstance(items,dict):
            continue
        snapshot=items.get("work",items)
        last=""
        for event in snapshot.get("events",[]):
            ensure(event["previous"]==last,"event link")
            last=fingerprint([event["work"],event["kind"],event["minute"],event["data"],last])
            ensure(event["checksum"]==last,"event changed")
        if "journal" in snapshot:
            entries=snapshot["journal"]
            billed=sum(x["cents"] for x in entries if x["credit"]=="obligations")
            ensure(billed==snapshot["state"]["spent"],"spend")
            ensure(all(type(x["cents"]) is int and x["cents"]>0 for x in entries),"cents")
            if "assessment" in snapshot["state"]:
                claim=snapshot["state"]["assessment"]
                earned=sum(x["cents"]*((x["credit"]=="earned")-(x["debit"]=="earned")) for x in entries)
                ensure(claim["earned"]==earned and claim["modeled_net"]==earned-billed,"financial assessment")
                ensure(claim["cash"] is None and claim["profit"] is None,"unsupported attribution")
    complete=trace["operational"]["complete"]
    events=complete["work"]["events"]
    by_kind=lambda k:[e["data"] for e in events if e["kind"]==k]
    ensure(by_kind("request")[0]["registration"]==fingerprint(b["before"]),"wrong plan")
    ensure(by_kind("observed")[0]["fields"]==by_kind("durable intent")[0],"provider mismatch")
    scans=by_kind("accepted performance")
    due=lookup(trace,"records/public/pair/C1")["value"]["due"]
    ensure(scans[0]["arrival"]<=due<scans[1]["arrival"] and scans[1]["replaces"]==scans[0]["ref"],"revision")
    ensure(complete["next"]==["reserve","decline"] and complete["other_unchanged"],"causal withdrawal")
    ensure(complete["effects"]==1 and trace["operational"]["veto"]["writes"]==0,"write count")
    ensure(trace["operational"]["race"]==["acquired","resource busy"],"race")
    ensure(trace["operational"]["ambiguous"]["child"]=="hold","ambiguous")
    print("All source pointers, common input, event chains, spend, revisions and operating checks verified")
    with (folder/"outcomes.csv").open(newline="") as f:
        lines=list(csv.DictReader(f))
    rows={}
    for item in lines:
        rows.setdefault((item["scenario"],item["arm"]),[]).append(item)
    reviewed=0
    for name,record in control["scenarios"].items():
        examiner=Examiner(data[name])
        frontier=examiner.frontier()
        ensure({k:str(v) for k,v in frontier.items()}==record["frontier"],"frontier "+name)
        for arm,amount in record["scores"].items():
            policy=control["policies"][name][arm]["decision"]
            expected,realizations=examiner.score(policy)
            if arm=="candidate":
                ensure(expected==max(frontier.values()),"better admissible policy")
                ensure(policy==trace["decisions"][name]["proposal"],"not registered")
            ensure(Q(amount)==expected,"expected value")
            for actual,baseline in zip(rows[name,arm],realizations,strict=True):
                ensure(json.loads(actual["state"])==baseline["state"],"world")
                for k,v in (baseline|baseline["costs"]).items():
                    if k in {"state","costs"}:
                        continue
                    ensure(actual[k]==("" if v is None else str(v)),"outcome field "+k)
                reviewed+=1
    ensure(reviewed==len(lines),"unmatched outcomes")
    for arm,v in control["means"].items():
        ensure(sum(Q(s["scores"][arm]) for s in control["scenarios"].values())==Q(v)*len(control["scenarios"]),"mean")
    print(f"Recomputed {reviewed} outcomes and all {len(control['scenarios'])} admissible-policy frontiers")
    from .drift import verify as check_drift, verify_incident
    check_drift(folder)
    verify_incident(folder)
    print("No external verifier, signed integration, field result or attribution is implied.")


if __name__=="__main__":
    verify(Path(sys.argv[1] if len(sys.argv)>1 else "run"))
