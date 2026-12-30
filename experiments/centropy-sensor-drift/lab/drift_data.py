"""Open synthetic instrument trials, predeclared before any slot. No outcome flag in the input."""
from random import Random

from .cases import public, row


def data(case="balanced", *, variant="pair", index=0, n=256):
    rows=public(variant)
    fields={r["field"]:r["value"] for r in rows}
    device=fields["instruments"][index]
    owner=device["owner"]
    a,b=sorted(fields["gates"][device["gate"]]["values"])
    device["audit"]="cycle"
    fields["permissions"]["metrology"]="inspection office"
    fields["permissions"]["monitoring"]={device["key"]:"cycle"}
    fields["tariff"]["monitor"]=10
    spacing=32
    start=-40-(4*n-1)*spacing
    light,scale=("optical switch","load cell") if variant!="transfer" else ("loopback counter","output logger")
    info=dict(instrument=device["key"],gate=device["gate"],unit="min",witnesses=[light,scale],
              start=start,spacing=spacing,block=2*n,max_age=60,sampling="scheduled",
              units={owner:"min",light:"s",scale:"ms"},
              dependencies={owner:["controller","bus A"],light:["quartz B","beam"],scale:["quartz C","load bridge"],
                            "access register":["controller"],"inspection office":["registry"]})
    rows.append(row("M0","cycle","audit_protocol",info,"inspection office",at=start-60))
    misses={"clean":(0,0),"balanced":(n//4,n//4),"optimistic":(0,n//2),
            "pessimistic":(n//2,0),"near":(n//5,n//5),"small":(n//10,n//10),"cluster":(0,0),
            "ramp":(0,0),"mix":(0,0),"incomplete":(n//4,n//4),"common":(0,0),"stale":(0,0)}
    errors=misses[case]
    # Separate generated physical durations from the controller's observation channel.
    rng=Random(1189)
    drift=[set(rng.sample(range(n),k)) for k in errors]
    if case=="ramp":
        # Eight chronological cohorts, with an increasing fraction of early errors.
        for block in range(8):
            drift[1].update(rng.sample(range(block*n//8,(block+1)*n//8),block*n//128))
    if case=="cluster":
        drift[1]=set(range(n-8,n))
    if case=="common":
        info["dependencies"][light].append("bus A")
    if case=="stale":
        info["max_age"]=20
    for i in range(4*n):
        at=start+i*spacing
        group=i%2
        if case=="mix" and i>=2*n:
            group=int(i%4!=0)
        actual=(a,b)[group]
        reported=(b,a)[group] if i>=2*n and (i-2*n)//2 in drift[group] else actual
        subject=f"cycle/{i}"
        for letter,channel,value,when in [("S",owner,reported,3),("O",light,actual*60,actual),
                                          ("L",scale,actual*60000,actual)]:
            if case=="incomplete" and i==4*n-1 and letter=="O":
                continue
            rows.append(row(f"{letter}-{i}",subject,"duration",value,channel,info["units"][channel],
                            at=at,seen={"planner":at+when,"auditor":at+when}))
    return rows


def amendments(records, minute=3, n=256):
    """Revised native controller export. Witness readings never change."""
    values=next(r["value"] for r in records if r["field"]=="gates")
    sensor=next(r["value"][0] for r in records if r["field"]=="instruments")
    fast=min(values[sensor["gate"]]["values"])
    targets={f"S-{k}" for k in range(4*n-15,4*n,2)}
    return [dict(r,id=r["id"]+"r",value=fast,rev=2,replaces=r["id"],seen={"planner":minute})
            for r in records if r["id"] in targets]


def interlocked(n=256):
    rows=data("clean",n=n)
    terms={r["field"]:r["value"] for r in rows if r["subject"]=="lot"}
    device=terms["instruments"][0]
    terms["permissions"]["interlocks"]={device["key"]:dict(
        source="mechanical latch",minimum_dwell=9,dependencies=["escapement D"])}
    return rows


def occupancy(since=2,minute=3,load="pallet"):
    return row("X1",load,"engaged_since",since,"mechanical latch","min",at=minute)
