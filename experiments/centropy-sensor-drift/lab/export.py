"""Export reproducible development evidence. No hidden test interfaces or private inputs."""
import csv
from fractions import Fraction as Q
import json
from pathlib import Path
import sys
from centropy.audit import reconstruct
from centropy.reason import plan
from .campaign import campaign
from .incident import incident
from .benchmark import run, CASES, ARMS
from .cases import public
from .history import incidents
from .journey import replay
from .replay import blind


def write_json(path,value):
    path.write_text(json.dumps(value,indent=2,sort_keys=True,ensure_ascii=False)+"\n", encoding="utf-8")


def export(folder):
    folder.mkdir(exist_ok=True,parents=True)
    sources={k:public(k) for k in CASES+("unknown","uncalibrated")}
    history=[r for r in incidents() if "auditor" in r["rights"]]
    proof=blind()
    ledger=replay()
    records=dict(public=sources, historical=history)
    table,raw,policies=run()
    paths={name:plan(v) for name,v in sources.items()}
    means={a:str(sum(Q(t["scores"][a]) for t in table.values())/len(table)) for a in ARMS}
    trace=dict(scope="synthetic development only", units="USD cents and relative minutes",
               redaction="Fictional roles and references. No routing capabilities or raw databases.",
               records=records, blind=proof, operational=ledger,
               history={str(n):reconstruct(history,n) for n in (30,33)}, decisions=paths,
               claims=[
            dict(claim="The local option expires before the scheduled reading. Holding it costs 400.",
                 refs=["records/public/pair/F1","records/public/pair/I1","blind/before/proposal"]),
            dict(claim="Both active prerequisites must clear by minute 8.",
                 refs=["records/public/pair/G1","records/public/pair/S1","records/public/pair/R1",
                       "records/public/pair/C1","blind/before/switches/direct"]),
            dict(claim="The answer changes the action. A missed answer activates the preserved option.",
                 refs=["blind/branches/early","blind/branches/blocked","blind/branches/late",
                       "operational/late/events","records/public/pair/T1"]),
            dict(claim="A different source corroborates the synthetic lead's cue.",
                 refs=["records/historical/H4","records/historical/H7","records/historical/H8","history/30/changes"]),
            dict(claim="There is an off-queue event and unresolved evidence of an exception.",
                 refs=["records/historical/H13","records/historical/H14","records/historical/H15",
                       "records/historical/H16","records/historical/H17","history/30/conflicts"]),
            dict(claim="The independent simulated receiving record changes and the next slot is released.",
                 refs=["operational/complete/work/events","operational/complete/work/journal",
                       "records/public/pair/C1","operational/complete/next"]),
            dict(claim="A constrained two-leg arrangement clears both parties' cost floors.",
                 refs=["records/public/relay/R1","decisions/relay/switches","operational/relay/events"]),
            dict(claim="A duplicate blocks closure. A crash after success does not duplicate the effect.",
                 refs=["operational/ambiguous","operational/crash"]),
            dict(claim="A fresh credential is required for each outstanding reading.",
                 refs=["operational/stale","operational/complete/work/events"]),
               ])
    write_json(folder/"trace.json",trace)
    summary=dict(units="exact rational USD cents",means=means,scenarios=table,policies=policies)
    write_json(folder/"comparison.json",summary)
    count=0
    with (folder/"outcomes.csv").open("w",newline="",encoding="utf-8") as file:
        w=csv.writer(file,lineterminator="\n")
        costs=["read","displacement","delay","compute","failure","rescue","vendor"]
        w.writerow(["scenario","arm","state","event","probability","sensor","reported","action",
                    "minute","arrival","gross",*costs,"net"])
        for key in CASES:
            for arm in ARMS:
                for e in raw[key][arm]:
                    w.writerow([key,arm,json.dumps(e["state"],sort_keys=True),e["event"],e["probability"],
                        e["sensor"],e["reported"],e["action"],e["minute"],e["arrival"],e["gross"],
                        *[e["costs"][c] for c in costs],e["net"]])
                    count+=1
    monitored=campaign(folder)
    equipment=incident()
    write_json(folder/"drift.json",monitored)
    write_json(folder/"equipment.json",equipment)
    template=Path(__file__).with_name("report.html")
    if template.exists():
        payload=dict(records=sources["pair"],history=history, audit=trace["history"]["30"], replay=proof,
                     events=ledger["complete"]["work"]["events"], scores=table, means=means, count=count,
                     calibration=sources["noisy"][7], relay=sources["relay"][4])
        payload.update(live={k:equipment[k] for k in ("admit","block","missing","blind_spot")},
                       auditMeans=monitored["means"],auditCases={})
        with (folder/"trials.jsonl").open() as f:
            for line in f:
                name,rows=json.loads(line)
                case=monitored["runs"][name]
                before=case["plan"]
                key,audit=next(iter(before["metrology"].items()))
                slot=audit["errors"][0][0] if audit["errors"] else "cycle/512"
                payload["auditCases"][name]=dict(key=key,audit=audit,scores=case["scores"],
                   ask=before["proposal"]["kind"]=="request",
                   sample=[r for r in rows if r["subject"]==slot],
                   maps=[r for r in before["readings"] if r["instrument"]==key])
        data=json.dumps(payload,sort_keys=True,separators=(",",":")).replace("<","\\u003c")
        (folder/"report.html").write_text(template.read_text(encoding="utf-8").replace("/*DATA*/",data),encoding="utf-8")
    print(f"{len(CASES)} public development scenarios, {len(ARMS)} policies, {count} outcome rows")


if __name__=="__main__":
    export(Path(sys.argv[1] if len(sys.argv)>1 else "run"))
