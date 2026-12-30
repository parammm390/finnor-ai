"""Synthetic underwriting challenge against the signed fixture. Standard library only.

An exact-rational oracle values each sales vintage directly, sums net flows from
inception, enumerates the entire joint grid and compares all contingent policies.
No FINNOR code is imported. This verifies formula execution, not business truth.
"""
import hashlib
import itertools
import json
import math
import random
import re
import sys
from collections import Counter
from fractions import Fraction as F
from pathlib import Path
from urllib.request import Request, urlopen


def check(condition, message):
    if not condition:
        raise ValueError(message)


def post(url, data, headers=None):
    req = Request(url, json.dumps(data).encode(), {'Content-Type': 'application/json', **(headers or {})})
    with urlopen(req, timeout=30) as response:
        return json.load(response)


def generate(seed):
    rng = random.Random(seed)
    draw = rng.randint
    stress = dict(name='Tight', weightBps=draw(500,6500), startYear=draw(1,3),
                  churnBps=draw(100,4500), competitionBps=draw(0,9000), spreadBps=draw(0,2800),
                  claim=str(draw(5,110)), exitCut=str(draw(1,6)))
    base = dict(name='Normal', weightBps=10000-stress['weightBps'], startYear=1,
                churnBps=0, competitionBps=0, spreadBps=0, claim='0', exitCut='0')
    return dict(cohorts=[dict(sales='120', retentionBps=draw(7400,10000)),
                         dict(sales='80', retentionBps=draw(8000,10000))],
                priceBps=draw(0,1200), priceResponseBps=draw(0,15000), newSales=str(draw(15,60)),
                grossMarginBps=draw(4500,6900), fixedCosts=str(draw(28,75)),
                workingCapitalBps=draw(0,5000), capex=str(draw(0,20)), taxBps=draw(0,3500),
                ask=str(draw(180,550)), cash=str(draw(8,55)), minCash=str(draw(0,10)),
                debt=str(draw(40,170)), interestBps=draw(300,1600), maturityYear=draw(1,3),
                maxLeverage=str(draw(3,9)), refinanceMultiple=str(draw(1,6)), exitMultiple=str(draw(6,12)),
                alternativeBps=draw(0,1800), failureRecoveryBps=draw(0,7000), budget='3',
                regimes=[base, stress], tests=[
                    dict(question='Independent confirmation', cost=str(draw(0,6)), positiveBps=[draw(0,3000), draw(7000,10000)]),
                    dict(question='Repeat same source', cost='1', positiveBps=[6000,6000])])


def rate(bp):
    return F(bp, 10000)


def project(m, r):
    a = {k:F(v) for k,v in m.items() if isinstance(v, (str,int))}
    debt = a['debt']
    equity = a['ask'] - debt + a['cash']
    fee = rate(a['priceBps'])
    lost = fee * rate(a['priceResponseBps'])
    stress = r['startYear']
    open_sales = sum(F(c['sales']) for c in m['cohorts'])
    vintages = [(0, F(c['sales'])*(1+fee), rate(c['retentionBps'])) for c in m['cohorts']]
    years = []
    fault = 'Opening liquidity' if a['cash'] < a['minCash'] else None
    prior = open_sales
    for t in [1,2,3]:
        active = int(t >= stress)
        bookings = a['newSales'] * max(0, 1-lost-active*rate(r['competitionBps']))
        vintages.append((t, bookings, vintages[-1][2]))
        # Rebuild each vintage from its inception without using the prior year's reported cohorts.
        sales = sum(x * math.prod(max(0, renewal - (j == 1)*lost - (j >= stress)*rate(r['churnBps']))
                    for j in range(start+1,t+1)) for start,x,renewal in vintages)
        margin = sales*rate(a['grossMarginBps']) - a['fixedCosts']
        carry = debt*rate(a['interestBps'] + active*r['spreadBps'])
        tax = max(0,margin-carry)*rate(a['taxBps'])
        retained = min(debt, max(0,margin)*a['refinanceMultiple']) if t == a['maturityYear'] else debt
        earnings = sum(y['ebitda']-y['interest']-y['taxes'] for y in years) + margin-carry-tax
        cash = (a['cash'] + earnings - t*a['capex'] - (sales-open_sales)*rate(a['workingCapitalBps'])
                - active*F(r['claim']) - (a['debt']-retained))
        room = max(0,margin)*a['maxLeverage'] - retained
        for short, name in [(cash+debt-retained < a['minCash'],'liquidity'),
                            (cash < a['minCash'],'refinancing'), (room < 0,'covenant')]:
            if short and fault is None:
                fault = f'Year {t} {name}'
        years.append(dict(revenue=sales, ebitda=margin, interest=carry, taxes=tax, debt=retained,
                          paydown=debt-retained, cash=cash, headroom=room, newSales=bookings,
                          wcChange=(sales-prior)*rate(a['workingCapitalBps']), claim=F(r['claim'])*(t==stress)))
        debt, prior = retained, sales
    value = max(0,margin)*max(0,a['exitMultiple']-F(r['exitCut']))
    final = equity*rate(a['failureRecoveryBps']) if fault else max(0,value+cash-debt)
    npv = final/(1+rate(a['alternativeBps']))**3-equity
    return years, fault, dict(exitEv=value, exitEquity=final, npv=npv)


def reference(m):
    paths = [project(m,r) for r in m['regimes']]
    def breaks(path):
        return bool(path[1] or path[2]['npv'] < 0)
    shock = m['regimes'][1]
    keys = ['claim','exitCut','churnBps','competitionBps','spreadBps']
    sizes = [[0,1,2] if F(shock[k]) else [0] for k in keys]
    distances = []
    for v in itertools.product(*sizes):
        scaled = dict(shock, **{k:F(shock[k])*F(f,2) for k,f in zip(keys,v)})
        if breaks(project(m,scaled)):
            distances.append(sum(v)/2)
    # The zero vector has no shocks. Preserve the explicit base if timing matters.
    if breaks(paths[0]):
        distances.append(0)
    weights = [rate(r['weightBps']) for r in m['regimes']]
    values = [p[2]['npv'] for p in paths]
    now = sum(p*x for p,x in zip(weights,values))
    tests = {}
    for test in m['tests']:
        positive = [rate(i) for i in test['positiveBps']]
        # Enumerate all four complete contingent actions rather than choosing a sign twice.
        def policy(yes,no):
            return sum(p*x*(q*yes + (1-q)*no) for p,x,q in zip(weights,values,positive))
        gross = max(policy(*v) for v in itertools.product((0,1),repeat=2)) - max(now,0)
        cost = F(test['cost'])
        tests[test['question']] = dict(gross=gross, net=gross-cost,
                probability=sum(p*q for p,q in zip(weights,positive)), eligible=cost<=F(m['budget']) and gross>cost)
    nearest = min(distances, default=None)
    action = ('Reject current terms' if max(values) <= 0 else 'Investigate' if any(t['eligible'] for t in tests.values())
              else 'Negotiate' if nearest is not None or now<=0 else 'Review with committee')
    return paths, now, tests, nearest, action, math.prod(map(len,sizes))


def main(key_path, out):
    key = json.loads(Path(key_path).read_bytes())
    work = key['expected'][0]['workId']
    check(key['applicationRole']=='finnor_app' and re.fullmatch('[a-f0-9-]{36}',work), 'Disposable fixture required')
    auth = post('http://127.0.0.1:4592/auth/v1/token?grant_type=password',
                dict(email='employee@desk-fixture.invalid',password='disposable-employee-desk'))
    endpoint = 'http://127.0.0.1:4591/api/works/'+work+'/investigation'
    series = [generate(i) for i in range(2000,2100)]
    seal = hashlib.sha256(json.dumps(series, sort_keys=True).encode()).hexdigest()
    print('Synthetic specification',seal,flush=True)
    rows = []
    counts = Counter()
    for seed,m in enumerate(series,2000):
        paths, expected, tests, distance, action, grid = reference(m)
        response = post(endpoint,dict(mode='scenario',model=m),{'Authorization':'Bearer '+auth['access_token']})
        report = response['report']
        check(response['workId']==work and report['executionAuthorityGranted'] is False and not report['pins'], str(seed))
        actual = report['model']
        check(actual['inputs']==m and len(actual['paths'])==len(paths), 'Input drift '+str(seed))
        def compare(got, want):
            for k,v in want.items():
                check(abs(F(got[k])-v)<=F(1,10**8), f'{seed} {k} {got[k]} vs {float(v)}')
                counts['amounts'] += 1
        for got,(years,breach,terminal) in zip(actual['paths'],paths):
            check(got['failure']==breach and len(got['years'])==3, f'{seed} breach')
            for a,b in zip(got['years'],years):
                compare(a,b)
            compare(got,terminal)
            counts[breach or 'no operating breach'] += 1
        compare(actual,dict(expectedNpv=expected))
        check(sorted(t['question'] for t in actual['tests'])==sorted(tests), 'Test set')
        for t in actual['tests']:
            want = tests[t['question']]
            check(t['eligible'] is want['eligible'], 'Budget '+str(seed))
            compare(t,{k:v for k,v in want.items() if k!='eligible'})
        first = actual['breakPoint']
        check((first and first['distance'])==distance, f'{seed} distance')
        check(actual['decision']==action, f'{seed} policy')
        check(report['decision'] != 'Review with committee', f'{seed} missing statement')
        counts['gridPoints'] += grid
        counts[action] += 1
        rows.append(dict(seed=seed, minimumDistance=distance, conditional=action, recommendation=report['decision']))
    result = dict(syntheticCases=len(rows), inputSha256=seal, counts=dict(counts), results=rows)
    with Path(out).open('x') as stream:
        json.dump(result, stream, indent=2)
        stream.write('\n')
    print(seal,counts)


if __name__ == '__main__':
    main(*sys.argv[1:])
