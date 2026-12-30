"""Second implementation for public development records only. No imports from the product."""
from fractions import Fraction as Q
from itertools import permutations, product
from functools import lru_cache


def ensure(value, reason):
    if not value:
        raise ValueError(reason)


class Examiner:
    def __init__(self, records):
        self.t={r["field"]:r["value"] for r in records if r["subject"]=="lot"}
        t=self.t
        self.o=t["order"]
        self.f=t["fallback"]
        self.c=t["tariff"]
        self.due=self.o["due"]
        self.bye=self.o["book_by"]
        self.keys=sorted(t["gates"])
        self.paths={"stop":[], "local":[]}
        for count in range(1,len(t["offers"])+1):
            for path in permutations(t["offers"], count):
                if path[0]["start"]!=self.o["origin"] or path[-1]["end"]!=self.o["target"]:
                    continue
                if any(u["end"]!=v["start"] for u,v in zip(path,path[1:])):
                    continue
                if len({e["start"] for e in path}|{self.o["target"]})!=count+1:
                    continue
                if len({e["resource"] for e in path})!=count:
                    continue
                if any(e["capacity"] < self.o["units"] or not e["consent"] or e["cost"] < e["floor"]
                       or e["op"] not in t["permissions"]["qualified"] for e in path):
                    continue
                self.paths["+".join(e["key"] for e in path)]=path
        self.probes={p["key"]:p for p in t["instruments"] if
            p.get("reliability") and p["role"]=="planner" and p["op"] in t["permissions"]["qualified"] and p["minutes"]<=self.bye}
        self.population=[]
        for indices in product(*(range(len(t["gates"][k]["values"])) for k in self.keys)):
            state={}
            mass=Q(1)
            for k,i in zip(self.keys,indices):
                gate=t["gates"][k]
                state[k]=gate["values"][i]
                weights=gate["weights"]
                ensure(weights,"unweighted records have no expected score")
                mass*=Q(weights[i],sum(weights))
            self.population.append((state,mass))
        ensure(sum(p for w,p in self.population)==1,"mass error")

    @lru_cache(maxsize=None)
    def complete(self, values, action, at):
        # Event simulation. Steps start when all of their input events have occurred.
        finished=set()
        tasks=list(self.t["steps"])
        end={}
        route=list(self.paths[action])
        travel=None
        gates=dict(zip(self.keys,values))
        for minute in range(self.due+1):
            finished.update(k for k,v in gates.items() if v<=minute)
            finished.update(k for k,v in end.items() if v<=minute)
            for task in tasks[:]:
                if set(task["needs"]) <= finished:
                    tasks.remove(task)
                    end[task["node"]]=minute+task["minutes"]
                    if not task["minutes"]:
                        finished.add(task["node"])
            if self.t["steps"][-1]["node"] in finished and minute >= at:
                while travel is None or travel<=minute:
                    if not route:
                        return minute
                    travel=minute+route.pop(0)["minutes"]
        return None

    def entry(self, w, action, time, probe=None, held=False, failed=False):
        ensure(action in self.paths and 0<=time<=self.bye,"illegal decision")
        if probe is not None:
            ensure(probe in self.probes, "denied probe")
            ensure(time==(self.bye if failed else self.probes[probe]["minutes"]),"bad time")
        ensure(action!="local" or time<=self.f["extended" if held else "expires"], "expired")
        path=self.paths[action]
        ensure(all(e["cutoff"]>=time for e in path),"route expired")
        cost=dict(read=self.probes[probe]["fee"] if probe else 0,
                  displacement=self.f["hold"]*held, delay=self.c["delay"]*time,
                  compute=self.c["compute"]*(2 if time or probe else 1),
                  failure=self.c["failed"] if failed else 0, rescue=self.c["rescue"] if failed else 0,
                  vendor=sum(e["cost"] for e in path))
        finish=self.complete(tuple(w[k] for k in self.keys),action,time) if path else None
        gross=self.f["margin"] if action=="local" else (self.o["reward"] if finish is not None else 0)
        ensure(sum(cost.values())+max(-gross,0)<=self.c["budget"], "over budget")
        return dict(gross=gross, costs=cost, arrival=finish, net=gross-sum(cost.values()))

    def best_act(self, group, at, key=None, held=False, failed=False):
        totals={}
        for action in self.paths:
            try:
                totals[action]=sum(p*self.entry(w,action,at,key,held,failed)["net"] for w,p in group)
            except ValueError:
                continue
        if totals:
            return max(totals.values())

    def rate(self, p, w):
        if "by_value" in p:
            options=self.t["gates"][p["gate"]]["values"]
            return Q(*p["by_value"][options.index(w[p["gate"]])])
        return Q(*p["response"])

    def channel(self, p, w):
        truth=w[p["gate"]]
        correct=Q(*p["reliability"])
        yield truth,correct
        if correct!=1:
            other,=set(self.t["gates"][p["gate"]]["values"])-{truth}
            yield other,1-correct

    def frontier(self):
        """Enumerate information sets, never give an action access to an unobserved field."""
        candidates={}
        for when in range(self.bye+1):
            for hold in (False, True):
                v=self.best_act(self.population,when,None,hold)
                if v is not None:
                    candidates[f"wait {when}, hold {int(hold)}"]=v
        for sensor,p in sorted(self.probes.items()):
            silence=[]
            partitions={}
            for w,mass in self.population:
                rate=self.rate(p,w)
                for x,frequency in self.channel(p,w):
                    partitions.setdefault(x,[]).append((w,mass*rate*frequency))
                silence.append((w,mass*(1-rate)))
            for held in (True, False):
                missed=self.best_act(silence,self.bye,sensor,held,True)
                reached=[self.best_act(s,p["minutes"],sensor,held) for s in partitions.values()]
                if missed is not None and None not in reached:
                    candidates[f"{sensor}, hold {int(held)}"]=sum(reached)+missed
        return candidates

    def score(self, policy):
        """Read a precommitted policy and return every realized result, including losses."""
        request=policy.get("instrument")
        p=self.probes[request] if request else None
        events=[("immediate",Q(1),None)]

        contributions=[]
        for w,mass in self.population:
            if p:
                ontime=self.rate(p,w)
                events=[("on time",ontime*freq,obs) for obs,freq in self.channel(p,w)]
                events.extend([("late",(1-ontime)/2,None),("silent",(1-ontime)/2,None)])
            for event,chance,observed in events:
                failed=event in {"late","silent"}
                if not p:
                    branch=policy
                elif failed:
                    branch=policy["fallback"]
                else:
                    branch=next(b for b in policy["branches"] if b["observed"]==observed)
                calc=self.entry(w,branch["action"],branch["time"],request,policy.get("hold",False),failed)
                contributions.append(dict(state=w, event=event, reported=observed, probability=str(mass*chance),
                        sensor=request, action=branch["action"], minute=branch["time"], **calc))
        ensure(sum(Q(x["probability"]) for x in contributions)==1, "probabilities")
        return sum(Q(x["probability"])*x["net"] for x in contributions),contributions
