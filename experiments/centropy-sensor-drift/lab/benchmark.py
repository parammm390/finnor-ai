"""Open synthetic development matrix. No holdout loaders or private scoring keys."""
from fractions import Fraction as Q
from checks.economics import Examiner, ensure
from .cases import public
from .controls import comparator

CASES=("pair","transfer","switch","joint","exchange","mirror","thin","forecast_late",
       "costly","broken","stop","relay","selective","noisy","degraded")
ARMS=("v0","rule","stump","no_read","candidate")


def run():
    table,raw,policies={},{},{}
    for name in CASES:
        rows=public(name)
        judge=Examiner(rows)
        frontier=judge.frontier()
        scores={}
        raw[name],policies[name]={},{}
        for arm in ARMS:
            decision,model=comparator(rows,arm)
            score,details=judge.score(decision)
            scores[arm]=str(score)
            policies[name][arm]=dict(decision=decision, fitted=model)
            raw[name][arm]=details
            if arm=="candidate":
                ensure(Q(decision["net"][0])==score==max(frontier.values()), "nonoptimal "+name)
        table[name]=dict(scores=scores, frontier={k:str(v) for k,v in frontier.items()})
    return table,raw,policies


if __name__=="__main__":
    for scenario,row in run()[0].items():
        print(scenario, row["scores"])
