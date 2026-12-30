"""Offline cross-check. This file and economics.py import no planner or lab code."""
import json
from collections import defaultdict
from fractions import Fraction as Q
from functools import lru_cache
from hashlib import sha256
from itertools import product
from math import comb
from .economics import Examiner, ensure


def fingerprint(x):
    return sha256(json.dumps(x,sort_keys=True,separators=(",",":")).encode()).hexdigest()


class Forward(Examiner):
    """Prospective test channel supplied by the lab AFTER all decisions have been frozen."""
    def __init__(self, rows, rates):
        super().__init__(rows)
        self.rates=rates

    def channel(self,p,w):
        if p["key"] not in self.rates:
            yield from super().channel(p,w)
            return
        states=sorted(self.t["gates"][p["gate"]]["values"])
        true=w[p["gate"]]
        chance=Q(self.rates[p["key"]][states.index(true)])
        yield true,chance
        yield next(v for v in states if v!=true),1-chance

    def score_all(self,policies):
        scores,losses={},{}
        for name,policy in policies.items():
            value,outcomes=self.score(policy)
            fee=0 if name in ("previous","local") else self.c["monitor"]
            for result in outcomes:
                result["costs"]["monitor"]=fee
                result["net"]-=fee
            ensure(all(sum(r["costs"].values())<=self.c["budget"] for r in outcomes),"budget")
            losses[name]=outcomes
            scores[name]=str(value-fee)
        return scores,losses


@lru_cache(maxsize=None)
def endpoint(n,k,lo):
    # Independently verify adjacent grid points straddle the 0.002 exact tail.
    if k==0:
        ensure(lo==0,"zero successes")
        return
    def upper_tail(x):
        a,b=x.numerator,x.denominator
        return Q(sum(comb(n,i)*(b-a)**i*a**(n-i) for i in range(n-k+1)),b**n)
    ensure(upper_tail(lo)<=Q(1,500)<=upper_tail(lo+Q(1,10000)),"binomial endpoint")


def verify_pairs(rows, result, minute=0):
    charter,=[r for r in rows if r["field"]=="audit_protocol"]
    schedule=charter["value"]
    p=next(p for r in rows if r["field"]=="instruments" for p in r["value"] if "audit" in p)
    owner=p["owner"]
    sources=[owner,*schedule["witnesses"]]
    dependencies=schedule["dependencies"]
    ensure(p["reliability"]==[1,1] and schedule["instrument"]==p["key"],"changed declaration")
    for witness in schedule["witnesses"]:
        for other in dependencies:
            if witness!=other:
                ensure(not (set(dependencies[witness])|{witness}) & (set(dependencies[other])|{other}),"related sources")
    by_time=defaultdict(dict)
    for r in rows:
        if r["field"]!="duration":
            continue
        ensure(not r["parents"] and r["seen"]["planner"]<=minute and "planner" in r["rights"],"ineligible measurement")
        ensure(r["source"] not in by_time[r["at"]],"duplicate source/time")
        by_time[r["at"]][r["source"]]=r
    audit=result["metrology"][p["key"]]
    width=schedule["block"]
    ensure(len(by_time)==audit["accepted"]==width*2,"missing scheduled observation")
    originals=[]
    observations, history=[],defaultdict(list)
    for i,at in enumerate(sorted(by_time)):
        triplet=[by_time[at][s] for s in sources]
        subject=charter["subject"]+"/"+str(i)
        ensure(at==schedule["start"]+i*schedule["spacing"] and
               all(r["subject"]==subject for r in triplet),"join")
        originals.extend(dict(r,roots=[r["source"]]) for r in triplet)
        sensor,optical,scale=triplet
        ensure([r["unit"] for r in triplet]==["min","s","ms"],"fixture units")
        ensure(optical["value"]*1000==scale["value"] and optical["value"]%60==0,"physical disagreement")
        truth=optical["value"]//60
        history[i//width,truth].append(int(truth==sensor["value"]))
        observations.append([subject,[r["id"] for r in triplet],sensor["value"],truth])
    ensure(fingerprint(originals)==audit["originals_digest"],"raw evidence")
    ensure(fingerprint(observations)==audit["pairs_digest"],"pair references")
    ensure([r for r in observations if r[2]!=r[3]]==audit["errors"],"residuals")
    decline=cluster=False
    for c in audit["classes"]:
        for j,window in enumerate(("prior","recent")):
            hits=history[j,c["state"]]
            n,k=len(hits),sum(hits)
            part=c[window]
            ensure((part["n"],part["correct"],Q(part["rate"]))==(n,k,Q(k,n)),"class rate")
            lo,hi=map(Q,part["interval"])
            endpoint(n,k,lo)
            endpoint(n,n-k,1-hi)
        fall=Q(c["prior"]["interval"][0])>Q(c["recent"]["interval"][1])
        ensure(fall==c["decline"],"direction")
        decline |= fall
        for length,label in [(8,"tail"),(n//2,"half")]:
            errors=length-sum(hits[-length:])
            tail=Q(sum(comb(length,i)*comb(n-length,n-k-i) for i in range(errors,min(length,n-k)+1)
                       if n-k-i<=n-length),comb(n,n-k))
            ensure(Q(c[label]["p"])==tail and errors==c[label]["errors"],"cluster probability")
            cluster |= tail<=Q(1,500)
    ensure(decline==audit["decline"] and cluster==audit["cluster"],"alarm")
    ensure(audit["status"]==("unstable" if cluster else "drift" if decline else "within bounds"),"status")
    return p,audit


def coefficients(n,rate):
    """PMF numerators by consecutive ratios rather than factorials."""
    a,b=rate.numerator,rate.denominator-rate.numerator
    if not b:
        return [0]*n+[1]
    out=[b**n]
    for i in range(n):
        out.append(out[-1]*(n-i)*a//((i+1)*b))
    return out


def verify_cover(audit,policy,prices):
    c=policy["certificate"]
    counts=[item["recent"] for item in audit["classes"]]
    m,n=[item["n"] for item in counts]
    x,y=map(Q,c["stakes"])
    loss=x*(m-counts[0]["correct"])/m+y*(n-counts[1]["correct"])/n
    budget=Q(c["budget"])
    ensure(loss==Q(c["observed"]) and loss<budget,"wrong measured shortfall")
    ensure(Q(c["nominal"])==prices(1,1) and
           x==prices(1,1)-prices(0,1) and y==prices(1,1)-prices(1,0),"wrong error costs")
    ensure(Q(c["nominal"])-budget==Q(c["floor"]),"wrong floor")
    widths=[min(m, (loss-y*j/n)*m//x) for j in range(n+1)]
    cursor=max(Q(0),(budget-y)/x)
    for left,right,ppm in c["cover"]:
        a,b=Q(left),Q(right)
        ensure(a==cursor and b>a,"line coverage gap")
        other=(budget-x*b)/y
        ensure(0<=other<=1,"invalid rate")
        first,second=coefficients(m,a),coefficients(n,other)
        for j in range(m):
            first[j+1]+=first[j]
        total=sum(second[i]*first[limit] for i,limit in enumerate(widths) if limit>=0)
        den=a.denominator**m * other.denominator**n
        ensure(total*40<=den and ppm==(total*1000000+den-1)//den,"unsafe economic certificate")
        cursor=b
    ensure(cursor==min(Q(1),budget/x) and c["bound_ppm"]==max(r[2] for r in c["cover"]),"incomplete proof")


def verify_prices(rows,plan,p,audit):
    if audit["cluster"]:
        ensure(plan["proposal"].get("instrument")!=p["key"],"used unstable sensor")
        return
    totals=[]
    for held in (True,False):
        candidate=next(r for r in plan["readings"] if r["instrument"]==p["key"] and r["hold"]==held)
        reports=[x["state"] for x in audit["classes"]]
        corners=list(product(*(x["recent"]["interval"] for x in audit["classes"])))
        checker=Forward(rows,{p["key"]:corners[0]})
        eligible=[]
        for action in checker.paths:
            try:
                checker.entry(checker.population[0][0],action,p["minutes"],p["key"],held)
                eligible.append(action)
            except ValueError:
                pass
        ensure({tuple(m["mapping"]) for m in candidate["policy_bounds"]}==set(product(eligible,repeat=2)),
               "missing decision map")
        lower=[]
        for m in candidate["policy_bounds"]:
            strategy=dict(instrument=p["key"],hold=held,fallback=candidate["fallback"],
                      branches=[dict(observed=v,time=p["minutes"],action=a) for v,a in zip(reports,m["mapping"])])
            def simulate(point):
                checker.rates={p["key"]:point}
                return checker.score(strategy)[0]-checker.c["monitor"]
            values=[simulate(point) for point in corners]
            ensure([str(min(values)),str(max(values))]==m.get("rectangular_net",m["net"]),"policy interval")
            if "rectangular_net" in m:
                ensure(candidate["certificate"]["mapping"]==m["mapping"] and
                       candidate["certificate"]["floor"]==m["net"][0] and
                       Q(m["net"][0])==Q(plan["now"]["net"][0])+1 and
                       m["net"][1]==m["rectangular_net"][1],"uncertified update")
                verify_cover(audit,candidate,lambda a,b:simulate([a,b]))
            ensure(str(simulate([x["recent"]["rate"] for x in audit["classes"]]))==m["estimate"],"point value")
            lower.append(Q(m["net"][0]))
        ensure(Q(candidate["net"][0])==max(lower),"suboptimal map")
        totals.append(max(lower))
    ensure(Q(plan["proposal"]["net"][0])==max(totals+[Q(plan["now"]["net"][0])]),"wrong acquisition")


def verify(folder):
    data=json.loads((folder/"drift.json").read_text())
    with (folder/"trials.jsonl").open() as records:
        seen=set()
        count=0
        for line in records:
            name,rows=json.loads(line)
            ensure(name not in seen,"duplicate case")
            seen.add(name)
            case=data["runs"][name]
            ensure(fingerprint(rows)==case["input"],"mismatched input")
            p,audit=verify_pairs(rows,case["plan"])
            verify_prices(rows,case["plan"],p,audit)
            ensure(case["policies"]["candidate"]==case["plan"]["proposal"],"uncommitted policy")
            scores,outcomes=Forward(rows,case["future_rates"]).score_all(case["policies"])
            ensure(scores==case["scores"] and outcomes==case["outcomes"],"forward outcomes")
            count+=sum(len(v) for v in outcomes.values())
        ensure(seen==set(data["runs"]),"missing trial data")
    for arm,v in data["means"].items():
        ensure(Q(v)==sum(Q(c["scores"][arm]) for c in data["runs"].values())/len(seen),"average")
    print(f"Verified {len(seen)} monitored cases, original source triples, exact intervals, action maps and {count} outcomes")

def verify_incident(folder):
    events=json.loads((folder/"equipment.json").read_text())
    records=events["records"]
    terms={x["field"]:x["value"] for x in records if x["subject"]=="lot"}
    due=terms["order"]["due"]
    limit=due-terms["steps"][-1]["minutes"]-terms["offers"][0]["minutes"]
    phases=("admit","block","missing","revision","blind_spot")
    ensure(len({events[k]["precommit"] for k in phases})==1,"different plan")
    for k in phases:
        replay=events[k]
        ensure(replay["input"]==fingerprint(records) and replay["deadline"]==5,"wrong terms")
        ensure(replay["before_restart"]==replay["after_restart"],"lost restart spend")
        by=defaultdict(list)
        previous=""
        for e in replay["events"]:
            ensure(previous==e["previous"],"broken link")
            previous=fingerprint([e["work"],e["kind"],e["minute"],e["data"],previous])
            ensure(e["checksum"]==previous and e["work"]=="W","event mismatch")
            by[e["kind"]].append(e["data"])
        ensure(len(by["registered"])==len(by["request"])==len(by["reserved"])==1,"wrong acquisition")
        ensure(fingerprint(by["registered"][0]["plan"])==by["request"][0]["registration"]==replay["precommit"],"uncommitted read")
        ensure(by["reserved"][0]["answer"]["value"]==4 and by["reserved"][0]["pick"]["action"]=="direct","wrong report")
        ensure(replay["phase"]=="closed" and replay["profit"] is None and replay["cash"] is None,"claim")
        entries=replay["journal"]
        billing=sum(line["cents"] for line in entries if line["credit"]=="obligations")
        ensure(replay["spent"]==billing,"journal")
        if k=="revision":
            change,=by["audit revised"]
            ensure(change["prior"]["usable"] and change["current"]["cluster"] and
                   len(change["revisions"])==8 and change["fee"]==12,"revised audit")
            changed={r["replaces"]:r for r in change["revisions"]}
            verify_pairs([changed.get(r["id"],r) for r in records],
                         dict(metrology={"bay clock":change["current"]}),minute=3)
        else:
            test,=by["physical cross-check"]
            if k!="missing":
                raw=test["record"]
                policy=terms["permissions"]["interlocks"]["bay clock"]
                ensure(raw["source"]==policy["source"] and raw["subject"]==by["durable intent"][0]["load"]
                       and not raw["parents"] and raw["at"]==3,"wrong constraint source")
                earliest=raw["value"]+policy["minimum_dwell"]
                ensure(test["earliest"]==earliest and test["latest"]==limit and
                       test["permit"]==(earliest<=min(4,limit)),"bad physical bound")
            else:
                ensure(not test["permit"],"missing record permitted")
        if replay["writes"]:
            ensure(k in ("admit","blind_spot") and replay["writes"]==1,"unsafe dispatch")
            ensure(by["observed"][0]["fields"]==by["durable intent"][0],"unmatched provider")
            gross=terms["order"]["reward"] if by["accepted performance"][0]["arrival"]<=due else 0
        else:
            ensure(len(by["intent withdrawn"])==len(by["decision withdrawn"])==1,"withdrawal")
            ensure(by["internal commitment"]==[{"action":"local"}] and not by["observed"],"unsafe commitment")
            gross=terms["fallback"]["margin"]
        ensure(gross-billing==replay["net"],"wrong net")
    first=lambda side:[e for e in events[side]["events"] if e["minute"]<=3]
    ensure(first("blind_spot")==first("admit"),"supposedly indistinguishable histories differ")
    ensure(first("admit")[:6]==first("block")[:6],"different before independent record")
    ensure(events["avoid"]["writes"]==0 and events["avoid"]["spent"]==12,"unnecessary probe")
    print("Verified common precommitment, physical veto, post-restart correction, ledger and indistinguishable loss")
