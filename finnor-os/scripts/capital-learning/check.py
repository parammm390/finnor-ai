"""Independent decimal/ratio reconstruction. No policy code or stored score inputs."""
import calendar
import csv
import hashlib
import json
import math
import sys
from fractions import Fraction as Q
from pathlib import Path

raw = Path(sys.argv[1]).read_bytes()
report = json.loads(Path(sys.argv[2]).read_bytes())


def require(condition, note):
    if not condition:
        raise ValueError(note)


require(hashlib.sha256(raw).hexdigest() == report["sourceSha256"], "source mismatch")
lines = raw.decode("latin1").splitlines()
header = next(i for i, line in enumerate(lines) if "Value Weighted Returns -- Monthly" in line)
reader = csv.reader(lines[header+1:])
names = [name.strip() for name in next(reader)[1:]]
months = []
examples = []
for index, row in enumerate(reader):
    if not row or row[0] > "202512":
        break
    year, month = divmod(1926*12 + 6 + index, 12)
    date = f"{year:04}{month+1:02}"
    require(row[0] == date, "calendar gap")
    if index >= 12:
        strengths = [math.prod(10000 + prior[j] for prior in months[index-12:index-1]) for j in range(10)]
        best = strengths.index(max(strengths))
        unit = 10000**11
        probability = Q(55 if strengths[best] > unit else 45, 100)
        total = sum(strengths)
        state = ("stress" if total < 9*unit else "contraction" if total < 10*unit
                 else "expansion" if total > 11*unit else "transition")
    returns = [int(Q(x.strip())*100) for x in row[1:]]
    require(len(returns) == 10 and min(returns) >= -10000 and -9999 not in returns, "missing return")
    if index >= 12:
        margin = returns[best] - (sum(returns)+5)//10
        examples.append((date, date+"01", date+str(calendar.monthrange(year,month+1)[1]), names[best], state, probability, margin))
    months.append(returns)
require(len(examples) == 1182, "changed census")
control = [(str(i), str(1000+i), str(1003+i), "execution",
            "stress" if 160 <= i < 320 else "expansion", Q(4, 5),
            1 if (i % 5 == 0) == (160 <= i < 320) else -1) for i in range(480)]


def verify(source, tape):
    run = report[source]
    require(run["protocol"] == dict(version="capital-replay-1", memory=256, priorMass=8, bins=5,
            developmentFraction=0.5, minHoldout=30, minGain=0.005, alpha=0.05, tailFraction=0.05, maxPeriods=2000,
            maxRegimeDamage=0.02, promotion="DISABLED"), "changed acceptance protocol")
    require(len(tape) == len(run["rows"]) and run["economicCredit"] is None and
            run["executionAuthorityGranted"] is False and run["protocol"]["promotion"] == "DISABLED", "scope")
    scores = {name: [] for name in ("A", "B", "C", "D", "withoutRisk", "withoutRegimeAndRisk")}
    for i, (key, date, known, risk, regime, p, margin) in enumerate(tape):
        actual = run["rows"][i]
        require([actual[k] for k in ["id", "at", "risk", "regime"]] == [key, date, risk, regime]
                and actual["result"] == {"known": known, "marginBps": margin}, "period mismatch")
        past = [x for x in tape[max(0,i-256):i] if x[2] < date]
        band = [x for x in past if int(x[5]*5) == int(p*5)]
        local = [x for x in band if x[4] == regime]
        matched = [x for x in local if x[3] == risk]

        def estimate(rows, mass=8, prior=p):
            return (sum(x[6] > 0 for x in rows) + mass*prior)/(mass+len(rows))

        predictions = dict(A=p, B=estimate(past), C=estimate(matched), D=estimate(past[-24:], 2, Q(1, 2)),
                           withoutRisk=estimate(local), withoutRegimeAndRisk=estimate(band))
        require(actual["history"] == len(past) and set(actual["predictions"]) == set(predictions)
                and float(p) == actual["p"], "information set")
        for name, prob in predictions.items():
            require(abs(actual["predictions"][name]-float(prob)) < 1e-12, f"{source} {name} {key}")
            if i >= len(tape)//2:
                taken = int(prob > Q(1, 2))*margin
                scores[name].append(((prob-int(margin > 0))**2, max(0, margin)-taken, taken, regime,
                                     risk, prob, int(margin > 0)))
    for name, records in scores.items():
        scored = run["scores"][name]
        n = len(records)
        count = (n+19)//20
        tail = sum(sorted(r[2] for r in records)[:count])/count
        require(scored["count"] == n and abs(float(sum(r[0] for r in records)/n)-scored["brier"]) < 1e-12
                and abs(sum(r[1] for r in records)/n-scored["proxy"]["regretBps"]) < 1e-10
                and abs(tail-scored["proxy"]["worstFivePercentBps"]) < 1e-10, f"score mismatch {name}")
        states = {r[3] for r in records}
        by_state = {r["regime"]: r["scores"][name] for r in run["regimes"]}
        require(set(by_state) == states, "missing regime")
        for state in states:
            losses = [r[0] for r in records if r[3] == state]
            require(len(losses) == by_state[state]["count"] and
                    abs(by_state[state]["brier"]-float(sum(losses)/len(losses))) < 1e-12, "regime score")
        residual = [Q(0)]*5
        mistakes = []
        for _, _, _, state, risk, prob, hit in records:
            residual[min(4,int(prob*5))] += prob-hit
            if abs(prob-hit) >= Q(4,5):
                mistakes.append((state,risk,hit))
        require(abs(float(sum(map(abs,residual))/n)-scored["calibrationError"])<1e-12
                and len(mistakes)-len(set(mistakes))==scored["repeatedHighConfidenceErrors"], "calibration or mistakes")
    require(len(run["comparisons"])==5 and {c["arm"] for c in run["comparisons"]}==set(scores)-{"A"}, "arms")
    for c in run["comparisons"]:
        arm = c["arm"]
        base = run["scores"]["A"]
        other = run["scores"][arm]
        gain = base["brier"]-other["brier"]
        floor = gain - math.sqrt(2*math.log(200)/n)
        bad_state = any(r["scores"][arm]["brier"] > r["scores"]["A"]["brier"]+.02 for r in run["regimes"])
        bad_tail = other["proxy"]["worstFivePercentBps"] < base["proxy"]["worstFivePercentBps"]
        bad_regret = other["proxy"]["regretBps"] > base["proxy"]["regretBps"]
        expected = ("REJECT" if bad_state or bad_tail or bad_regret or gain <= 0 else
                    "INCONCLUSIVE" if floor < .005 or n < 30 else "INDEPENDENT_REVIEW_REQUIRED")
        require(c["verdict"] == expected and abs(c["gain"]-gain) < 1e-12 and
                abs(c["simultaneousLowerBoundIfIndependent"]-floor) < 1e-12, "gate mismatch")
    print(source, len(tape), "periods verified,", n, "held out per method")
    for name, row in run["scores"].items():
        print(name, round(row["brier"], 6), round(row["proxy"]["regretBps"], 2),
              round(row["proxy"]["worstFivePercentBps"], 2))


verify("historical", examples)
lagged = [(*row[:2], examples[i+1][2] if i+1 < len(examples) else "20260131", *row[3:])
          for i,row in enumerate(examples)]
verify("delayed", lagged)
verify("controlled", control)
require(report["live"] is None and report["shadow"] is None, "scorecard contamination")
