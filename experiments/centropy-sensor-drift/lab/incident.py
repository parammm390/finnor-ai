"""Open equipment contradiction experiment with the ordinary Work state machine."""
from pathlib import Path
from tempfile import TemporaryDirectory

from centropy.book import Book
from centropy.records import digest
from .drift_data import data, interlocked, occupancy, amendments
from .journey import receive, receipt, rejected


def prepare(b,rows):
    decision=b.register("W",rows)
    b.grant("W",5)
    b.request("W")
    if receive(b)!="direct":
        raise ValueError("healthy history must support the report")
    b.assign("W","operator A",3)
    b.intent("W",3,"pallet")
    return decision


def play(directory,rows,mode):
    with Book(directory) as b:
        initial=prepare(b,rows)
        before=b.get("W")["spent"]
    with Book(directory) as b:
        restored=b.get("W")["spent"]
        if mode=="revision":
            b.revise_audit("W",3,amendments(rows,n=64))
            sent=False
        else:
            record={"admit":occupancy(-5),"block":occupancy(2),"missing":None,
                    "blind_spot":occupancy(-5)}[mode]
            sent=b.dispatch("W",3,loss=True,witness=record)
        if sent:
            b.reconcile("W",4)
            arrival=38 if mode=="blind_spot" else 27
            b.accept("W",arrival,receipt("pallet",arrival))
            assessed=b.assess("W",arrival+1)
            net=assessed["modeled_net"]
            b.close("W",arrival+2)
        else:
            rejected(lambda:b.dispatch("W",3))
            b.assign("W","operator B",3)
            b.internal("W",3)
            b.close("W",5)
            net=int(b.get("W")["picked"]["net"][0])
        current=b.get("W")
        return dict(input=digest(rows),precommit=digest(initial),before_restart=before,
                    after_restart=restored,events=b.trace("W"),journal=b.entries("W"),
                    spent=current["spent"],action=current["picked"]["action"],
                    phase=current["phase"],deadline=current["decision"]["deadline"],
                    writes=b.provider.count(),net=net,profit=None,cash=None)


def incident():
    rows=interlocked(n=64)
    result=dict(records=rows)
    for mode in ("admit","block","missing","revision","blind_spot"):
        with TemporaryDirectory() as temp:
            result[mode]=play(Path(temp),rows,mode)
    with TemporaryDirectory() as temp, Book(Path(temp)) as b:
        r=data("balanced",n=256)
        p=b.register("W",r)
        b.grant("W",5)
        denied=rejected(lambda:b.request("W"))
        b.select("W",0)
        b.assign("W","operator A",0)
        b.internal("W",0)
        b.close("W",5)
        result["avoid"]=dict(input=digest(r),decision=digest(p),denied=denied,
           events=b.trace("W"),spent=b.get("W")["spent"],writes=b.provider.count(),journal=b.entries("W"))
    return result
