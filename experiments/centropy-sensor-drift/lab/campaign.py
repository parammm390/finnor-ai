"""Public forward replays. The controller, its SLA and its calibration claim stay unchanged."""
from copy import deepcopy
from fractions import Fraction as F
from pathlib import Path
from tempfile import TemporaryDirectory
import json

from centropy.reason import plan, guarded_price, best
from centropy.records import contract, digest
from centropy.physics import worlds
from centropy.book import Book
from checks.drift import Forward
from .drift_data import data, amendments
from .journey import receive, rejected, receipt


def policies(rows):
    decision=plan(rows)
    t=contract(rows)[0]
    states=list(worlds(t))
    sensor=next(x for x in t["instruments"] if "audit" in x)
    audit=decision["metrology"][sensor["key"]]
    header=deepcopy([r for r in rows if r["subject"]=="lot"])
    terms=contract(header)[0]
    raw=next(x for x in terms["instruments"] if "audit" in x)
    raw.pop("audit")
    terms["permissions"].pop("monitoring")
    # Reconstruct the preceding policy by removing the new monitoring contract.
    terms["tariff"].pop("monitor")
    previous=plan(header)["proposal"]
    terms["tariff"]["monitor"]=t["tariff"]["monitor"]
    ablation=plan(header)["proposal"]
    freq=[c["recent"] for c in audit["classes"]]
    accuracy=F(sum(x["correct"] for x in freq),sum(x["n"] for x in freq))
    raw["reliability"]=[accuracy.numerator,accuracy.denominator]
    simple=plan(header)["proposal"]
    # One regression stump predicts correctness by true reference state. The fit uses
    # the empirical mean of each leaf. It has the same decision and booking tools.
    fit=deepcopy(audit)
    for c in fit["classes"]:
        c["recent"]["interval"]=[c["recent"]["rate"]]*2
    options=[decision["now"]]
    for held in (False,True):
        q=guarded_price(t,states,sensor,held,fit)
        if q and q["changes"] and F(q["net"][0])>F(decision["now"]["net"][0]):
            options.append(q)
    return decision,dict(previous=previous,ablation=ablation,pooled=simple,stump=best(options),
                         local=dict(action="local",time=0),candidate=decision["proposal"])


def campaign(folder):
    records={}
    cases=("clean","balanced","optimistic","pessimistic","small","mix","cluster","near","transfer","ramp")
    with (folder/"trials.jsonl").open("w",encoding="utf-8") as f:
        for case in cases:
            rows=data("optimistic",variant="transfer",index=1) if case=="transfer" else data(case)
            decision,arms=policies(rows)
            f.write(json.dumps([case,rows],sort_keys=True,separators=(",",":"))+"\n")
            # Separate next-job environment. These probabilities are never sent to the policy.
            future={"clean":["1","1"],"balanced":["3/4","3/4"],"optimistic":["1","1/2"],
                    "pessimistic":["1/2","1"],"small":["9/10","9/10"],"mix":["1","1"],
                    "cluster":["1","0"],"near":["4/5","4/5"],"ramp":["1","1/2"],"transfer":["1","1/2"]}
            key=next(iter(decision["metrology"]))
            rates={key:future[case]}
            scores,outcomes=Forward(rows,rates).score_all(arms)
            records[case]=dict(input=digest(rows),plan=decision,policies=arms,future_rates=rates,
                               scores=scores,outcomes=outcomes)
    means={arm:str(sum(F(r["scores"][arm]) for r in records.values())/len(records)) for arm in arms}
    return dict(runs=records,means=means,scope="open synthetic development replays",
                forward="Balanced physical states and declared response rates. Future test errors are separate from audit samples.")


if __name__=="__main__":
    from checks.drift import verify
    with TemporaryDirectory() as base:
        folder=Path(base)
        suite=campaign(folder)
        for k,c in suite["runs"].items():
            print(k,c["scores"])
        print("Mean",suite["means"])
        (folder/"drift.json").write_text(json.dumps(suite))
        verify(folder)
