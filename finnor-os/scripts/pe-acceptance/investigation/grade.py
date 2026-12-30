"""Independent arithmetic and event checks. No imports from the product or estimator."""
import hashlib
import json
import math
import random
import statistics
import sys
from pathlib import Path

root = Path(sys.argv[1])
if sys.argv[3:] not in ([], ['parity'], ['followup']):
    raise ValueError('Unknown experiment')


def read(name):
    return json.loads((root / name).read_bytes())


def sha(name):
    return hashlib.sha256((root / name).read_bytes()).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


parity = sys.argv[3:] == ['parity']
follow = parity or sys.argv[3:] == ['followup']
year = 2024 if parity else 2022 if follow else 2018
prefix = 'parity-' if parity else 'followup-' if follow else ''
lockName = prefix+'lock.json' if follow else 'locked.json'
lock = read(lockName)
require(sha(lockName) == sys.argv[2], 'Use the original prediction digest')
expected = {f'{year}-inputs.json', f'{year}-custody.json'} | {prefix+k+'.json' for k in ('candidate','baseline','model','cv')}
if parity:
    expected.remove('parity-model.json')
    expected.update(['parity-trees.json','parity-node-ms.json','parity-python-ms.json'])
if not follow:
    expected.add('reserve.json')
require(set(lock['files']) == expected, 'Incomplete seal')
for file,digest in lock['files'].items():
    require(sha(file) == digest, 'Prediction set changed')
require((lock['threshold'],lock['missedCost'],lock['falseAlarmCost'],lock['deadlineMs']) == (.2,4,1,1000), 'Scoring policy changed')
custody = read(f'{year}-custody.json')
previous = read('2016-custody.json')
if parity:
    previous.update(read('2022-custody.json'))
if follow:
    previous.update(read('2018-custody.json'))
    require(all(int(hashlib.sha256(('finnor/issuer/v1/' + v['cik']).encode()).hexdigest()[:8],16)%10 != 9
                for v in custody.values()), 'Reserved issuer')
labels = read(f'{year}-outcomes.json')
cuts = json.loads(Path(__file__).with_name('cuts.json').read_bytes())
for name, pin in cuts.items():
    if name == 'reserve.json' or int(name[:4]) <= year:
        require(sha(name) == pin, 'Unknown source cut ' + name)
require(lock['cutoff'] == f'{year}-04-01T00:00:00-04:00' and lock['externalSpendLimitUsd'] == 0, 'Changed limits')
issuers = {s['cik'] for s in custody.values()}
require(len(issuers) == len(custody) == lock['count'] and not issuers.intersection(s['cik'] for s in previous.values()), 'Issuer leakage')
require(all(f'{year}-01-01' <= s['acceptedEastern'] < f'{year}-04-01' for s in custody.values()), 'Invalid source dates')
require(set(labels) <= set(custody) and all(f'{year+1}-01-01' <= s['acceptedEastern'] < f'{year+1}-04-01' for s in labels.values()), 'Invalid outcome dates')


def indexed(file):
    rows = read(file)
    result = {row['case']:row for row in rows}
    require(len(rows)==len(result) and result.keys()==custody.keys(), 'Missing or duplicate case')
    return result


frozen = indexed(f'{year}-inputs.json')
events = {k:int(v['cash']) < 0 for k,v in labels.items()}


def wilson(k,n):
    if not n:
        return None
    z = 1.959964
    center = (k+z*z/2)/(n+z*z)
    half = z*math.sqrt(k*(n-k)/n + z*z/4)/(n+z*z)
    return [k/n, max(0,center-half), min(1,center+half)]


def rate(rows):
    return wilson(sum(rows),len(rows))


def score(predictions):
    missed, false = [], []
    loss, regret, bits = {}, {}, []
    invalid, late, alarms = [], [], []
    for key,row in predictions.items():
        f = frozen[key]['facts']
        expected = {'wc': int(f['currentAssets']) - int(f['currentLiabilities']),
                    'cashGap': int(f['netIncome']) - int(f['operatingCash'])}
        for field,value in expected.items():
            if not follow and str(value) != row[field]:
                invalid.append([key,field])
        p = row['p']
        require(type(p) in (float,int) and 0 <= p <= 1 and math.isfinite(row['ms']) and row['ms'] >= 0, 'Invalid prediction')
        if row['ms'] > lock['deadlineMs']:
            late.append(key)
        if key not in events:
            continue
        y = events[key]
        alert = p >= lock['threshold']
        if alert:
            alarms.append(key)
        if y and not alert:
            missed.append(key)
        if alert and not y:
            false.append(key)
        regret[key] = (lock['missedCost'] if y else lock['falseAlarmCost']) if y != alert else 0
        loss[key] = (p-y)**2
        bits.append(-math.log2(max(1e-12,p if y else 1-p)))
    counts = [sum(events.values()) - len(missed), len(missed), len(false), len(events)-sum(events.values())-len(false)]
    seconds = sum(row['ms'] for row in predictions.values()) / 1000
    elapsed = sorted(row['ms'] for row in predictions.values())
    profile = []
    for i in range(5):
        keys = [k for k in events if min(4, int(predictions[k]['p'] * 5)) == i]
        if keys:
            profile.append({'n':len(keys), 'averagePrediction':statistics.mean(predictions[k]['p'] for k in keys),
                            'observed':rate([events[k] for k in keys])})
    result = {'classificationTP_FN_FP_TN':counts, 'recall':rate([k in alarms for k in events if events[k]]),
        'falsePositiveRate':rate([k in alarms for k in events if not events[k]]),
        'precision':rate([events[k] for k in alarms]), 'brier':statistics.mean(loss.values()),
        'logLossBits':statistics.mean(bits), 'calibration':profile, 'regretUnits':sum(regret.values()),
        'correctArithmetic':None if follow else 2*len(predictions)-len(invalid),'wrongArithmetic':None if follow else invalid,
        'timeMsMedianP95Max':[statistics.median(elapsed),elapsed[int(len(elapsed)*.95)],elapsed[-1]],
        'late':late, 'inferenceSeconds':seconds}
    return result,loss,regret


def paired(a,b):
    deltas = [a[k]-b[k] for k in sorted(a)]
    rng = random.Random(8065)
    samples = sorted(sum(rng.choices(deltas, k=len(deltas)))/len(deltas) for _ in range(5000))
    return [statistics.mean(deltas),samples[124],samples[4874]]


# Both arms pass through one anonymous scoring function. No human review is implied.
arms = [indexed(prefix+name) for name in ['candidate.json','baseline.json']]
(a,l1,r1),(b,l2,r2) = map(score,arms)
work = [] if follow else sorted(row['workMs'] for row in arms[0].values())
regressions = [k for k in events if r1[k]>r2[k]]
gains = [k for k in events if r1[k]<r2[k]]
report = {'predictionLock':sha(lockName),'issuerCount':len(issuers),'observed':len(events),'unobserved':len(issuers)-len(events),
    'withheld':len(read('reserve.json')), 'eventCount':sum(events.values()),
    'candidate':a,'comparator':b,'comparatorName':read(prefix+'cv.json')['winner'],
    'signedWorkMsMedianP95Max':None if follow else [statistics.median(work), work[int(len(work)*.95)],work[-1]],
    'signedWorkSeconds':None if follow else sum(work)/1000, 'differenceBrier':paired(l1,l2),'differenceRegretPerCase':paired(r1,r2),
    'worseDecisions':sorted(regressions), 'betterDecisions':sorted(gains),
    'worseSquaredErrorCount':sum(l1[k]>l2[k] for k in events),
    'favorableCashAfterProfitLoss':sum(not events[k] and int(frozen[k]['facts']['netIncome']) < 0 for k in events),
    'negativeCashAfterProfit':sum(events[k] and int(frozen[k]['facts']['netIncome']) > 0 for k in events),
    'fullCostUsd':None,'independentExpertReview':None,'informationPerDollar':None,'peInvestmentRegret':None}
if parity:
    report['maxAbsDifference'] = max(abs(arms[0][k]['p']-arms[1][k]['p']) for k in frozen)
    require(report['maxAbsDifference'] <= 1e-12, 'Parity failed')
    report['batchMs'] = {k: read('parity-'+k+'-ms.json') for k in ['node','python']}
(root/(prefix+'report.json')).write_text(json.dumps(report, indent=2)+'\n')
(root/(prefix+'regressions.json')).write_text(json.dumps([
    {'case':k, 'candidate':arms[0][k]['p'], 'baseline':arms[1][k]['p'], 'negative':events[k],
     'regretDelta':r1[k]-r2[k], 'squaredErrorDelta':l1[k]-l2[k]}
    for k in events if r1[k]>r2[k] or l1[k]>l2[k]], indent=2)+'\n')
print({k:len(v) if k.endswith('Decisions') else v for k,v in report.items() if k not in ('candidate','comparator')})
for result in [a,b]:
    print({k:v for k,v in result.items() if k != 'calibration'})
