"""Development comparators. All arms receive the same public records and action tools."""
from collections import defaultdict
from fractions import Fraction

from centropy.records import contract
from centropy.physics import validate, worlds, legal_read, check_route
from centropy.reason import resolve, result, price, best, plan
from centropy.start import baseline


def fit_stump(t, population, eligible):
    """One weighted multi-output CART stump fitted on public scenario payoffs, no answer data."""
    actions=list(resolve(t,population,None,False,0)["alternatives"])
    training=[]
    for w,mass in population:
        vector=[result(t,k,check_route(t,k,0,False),0,w) for k in actions]
        training.append((w,mass,vector))
    fits=[]
    for k in sorted({r["gate"] for r in eligible}):
        for threshold in sorted(t["gates"][k]["values"])[:-1]:
            leaves=[]
            residual=Fraction(0)
            for side in (False,True):
                cell=[(m,y) for w,m,y in training if (w[k]<=threshold)==side]
                total=sum(m for m,v in cell)
                mean=[sum(m*v[i] for m,v in cell)/total for i in range(len(actions))]
                residual+=sum(m*sum((a-b)**2 for a,b in zip(v,mean)) for m,v in cell)
                leaves.append(dict(le=side,payoffs=dict(zip(actions,map(str,mean)))))
            fits.append((residual,k,threshold,leaves))
    if not fits:
        return None
    loss,key,limit,leaves=min(fits)
    return dict(sensor_field=key, split=limit, squared_error=str(loss), leaves=leaves)


def comparator(rows, method):
    if method=="v0":
        return baseline(rows),None
    if method in ("candidate","no_read"):
        return plan(rows,allow_read=method!="no_read")["proposal"],None
    t=validate(contract(rows)[0])
    pop=list(worlds(t))
    now=resolve(t,pop,None,False,0)
    eligible=[p for p in t["instruments"] if legal_read(t,p)]
    model=None
    if method=="stump":
        model=fit_stump(t,pop,eligible)
        subset=[p for p in eligible if model and p["gate"]==model["sensor_field"]]
    elif method=="rule":
        # Least expensive reading capable of changing the optimal action, then cost it fully.
        feasible=[]
        for p in eligible:
            groups=defaultdict(list)
            for w,m in pop:
                groups[w[p["gate"]]].append((w,m))
            outcomes={resolve(t,g,None,False,0)["action"] for g in groups.values()}
            if len(outcomes)>1:
                feasible.append(p)
        subset=sorted(feasible,key=lambda p:(p["fee"]+p["minutes"]*t["tariff"]["delay"],p["key"]))[:1]
    else:
        raise ValueError(method)
    options=[now]
    for p in subset:
        for held in (True,False):
            q=price(t,pop,p,held)
            if q and q["changes"] and Fraction(q["net"][0])>Fraction(now["net"][0]):
                options.append(q)
    return best(options),model
