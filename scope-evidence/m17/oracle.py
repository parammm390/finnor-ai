#!/usr/bin/env python3
"""M-17 v1.0 • offline public checker. Python 3.10+, standard library only.
python3 oracle.py inputs/clean.json   or   python3 oracle.py - < candidate.json
Success prints checked facts. Refusals expose only a check ID and public location.
"""
from hashlib import sha256
from itertools import product
from pathlib import Path
import json
import re
import sys

HERE = Path(__file__).resolve().parent
CASE = '75252e458c231a117074ceecc7e2439bfbeecad8a6ae4e2ac259c63086ec2501'
ROSTER = '3b5ba6f8d72e7d6bc54bb526e83f48c6edc3fd52a786c3a49b549adc73bbe8b9'
LOCK = {'B': 1, 'C': 2, 'D': 3}  # explicit public replan control, not a field fact
SCENARIOS = ('neither', 'hours', 'window', 'both')


class Refusal(Exception):
    pass


def require(ok, check, where='input'):
    if not ok:
        raise Refusal(check, where)


def unique(items):
    obj = dict(items)
    require(len(obj) == len(items), 'unique_json_keys')
    return obj


def parse(raw):
    return json.loads(raw.decode('utf-8'), object_pairs_hook=unique,
                      parse_constant=lambda _: require(False, 'finite_json'))


def frozen(file, digest):
    raw = (HERE / 'inputs' / file).read_bytes()
    require(sha256(raw).hexdigest() == digest, 'input_digest', file)
    return parse(raw)


def same(value, target):
    # Strict types throughout, even for nested Boolean vs 0/1 and USD vs floats.
    return json.dumps(value, sort_keys=True) == json.dumps(target, sort_keys=True)


def slots(job, start):
    return range(start, start + job['duration'])


def display(starts):
    return ' '.join(f'{k}@{s}' for k, s in sorted(starts.items(), key=lambda p: p[1])) or 'idle'


def total(jobs, starts):
    return sum(jobs[k]['usd'] for k in starts)


def solve(jobs, horizon):
    # Cartesian product = one exclusion or one valid start for each job.
    options = [[None, *range(1, min(j['due'], horizon) - j['duration'] + 2)]
               for j in jobs.values()]
    feasible = []
    for vector in product(*options):
        plan = {k: s for k, s in zip(jobs, vector) if s is not None}
        hours = [h for k, s in plan.items() for h in slots(jobs[k], s)]
        if len(hours) == len(set(hours)):
            feasible.append((total(jobs, plan), plan))
    best = max(v for v, _ in feasible)
    winners = sorted(display(p) for v, p in feasible if v == best)
    greedy, used = {}, set()
    for k in sorted(jobs, key=lambda x: (-jobs[x]['usd'], x)):
        for s in range(1, horizon + 1):
            hours = slots(jobs[k], s)
            if hours[-1] <= min(horizon, jobs[k]['due']) and used.isdisjoint(hours):
                greedy[k] = s
                used.update(hours)
                break
    return dict(feasible=len(feasible), optimal=winners, best_usd=best,
                greedy=display(greedy), greedy_usd=total(jobs, greedy),
                regret_usd=best-total(jobs, greedy), idle_usd=total(jobs, {}))


def placements(rows, jobs, horizon, loc):
    # Check proposed schedule separately from generating optimum values.
    require(type(rows) is list, 'placement_format', loc)
    seen, occupied = {}, {}
    for entry in rows:
        require(type(entry) is list and len(entry) == 2, 'placement_format', loc)
        k, s = entry
        require(type(k) is str and k in jobs, 'known_job', loc)
        require(k not in seen, 'single_use', loc)
        require(type(s) is int and s >= 1, 'integer_start', loc)
        for h in slots(jobs[k], s):
            require(h <= horizon, 'capacity', loc)
            require(h <= jobs[k]['due'], 'inclusive_due', loc)
            require(h not in occupied, 'crew_exclusive', f'{loc}/hour-{h}')
            occupied[h] = k
        seen[k] = s
    return seen


def schedules(case, c):
    require(case['crew'] == 1 and len(c['plans']) == 4, 'scenario_count')
    results = {}
    for n, name in enumerate(SCENARIOS):
        jobs = {j['id']: j.copy() for j in case['jobs']}
        horizon = case['extended'] if n % 2 else case['slots']
        if n >= 2:
            jobs['A']['due'] = case['extended']
        answer = solve(jobs, horizon)
        p = c['plans'][n]
        require(set(p) == {'name', 'starts', 'usd'} and p['name'] == name, 'scenario_order', name)
        starts = placements(p['starts'], jobs, horizon, name)
        require(same(p['usd'], total(jobs, starts)), 'face_sum', name)
        require(p['usd'] == answer['best_usd'], 'optimal', name)
        results[name] = dict(**answer, checked=display(starts), horizon=horizon, due_A=jobs['A']['due'])
    joint = results['both']['best_usd']
    losses = [(joint * pct // 100) - 150000 for pct in (40, 60)]
    require(same(c['downside_usd'], losses), 'fixed_cost_once')
    require(same(c['optional_usd'], [max(0, x) for x in losses]), 'optional_idle')
    return results, losses, jobs


def amounts(event):
    return [int(x.replace(',', '')) for x in re.findall(r'\$([0-9,]+)', event)]


def chronology(case, beacon):
    # Fold only the available prefix. Scope of "ready" is the one R-17 field.
    horizon, due = case['slots'], case['jobs'][0]['due']
    authority, effect, sends, served = 'none', 'unsent', 0, False
    gross = line = comparison = costs = None
    credits, disputed, recheck = {}, False, False
    for i, (key, _, detail) in enumerate(case['events'], 1):
        if key == 'terms':
            due, authority = case['extended'], 'superseded'
        elif key == 'capacity':
            horizon, authority = case['extended'], 'new-required'
        elif key == 'revoke':
            authority = 'withdrawn'
        elif key == 'timeout':
            authority, effect, sends = 'fresh-R-17', 'unknown', sends + 1
        elif key == 'observe':
            authority, effect = 'spent', 'readiness-only'
        elif key == 'settle':
            gross, = amounts(detail)
        elif key == 'operate':
            served = True
        elif key == 'book':
            line, comparison, costs = amounts(detail)
        elif key == 'credit':
            credits[key], = amounts(detail)
            recheck = True
        elif key == 'reject':
            disputed = True
        adjusted = line - sum(credits.values()) if line is not None else None
        estimate = None if disputed or adjusted is None else adjusted - comparison - costs
        portfolio = None if estimate is None else beacon + estimate
        yield dict(tick=i, event=key, due_A=due, hours=horizon, approval=authority,
                   sends=sends, effect=effect, service=served, gross_usd=gross,
                   posted_usd=line, credit_count=len(credits), adjusted_usd=adjusted,
                   recheck=recheck, atlas_usd=estimate, portfolio_usd=portfolio,
                   cash_change_usd=None, verified_profit_usd=None, owner_distribution_usd=None,
                   learning=False, release=False)


def check(c):
    case, roster = frozen('case.json', CASE), frozen('offers.json', ROSTER)
    require(type(c) is dict and set(c) == {'plans','downside_usd','optional_usd','replan',
            'events','readback','recipients','accounting'}, 'closed_schema')
    plans, losses, jobs = schedules(case, c)
    locked = placements(c['replan'], jobs, case['extended'], 'replan')
    require(all(locked.get(k) == s for k, s in LOCK.items()), 'preserve_commitments')
    require(total(jobs, locked) == plans['both']['best_usd'], 'replan_optimal')
    # Only two public allowlisted projections. Refuse without echoing any content.
    require(same(c['recipients'], {'Atlas':['A'], 'Beacon':['B','C','D']}), 'recipient_projection')
    require(same(c['readback'], {'at':6, 'independent':True, 'target':'R-17',
                 'matched':['account','original-request','record','field','version']}),
            'independent_target_match', 'observe')
    oracle = list(chronology(case, total(jobs, LOCK)))
    require(type(c['events']) is list and len(c['events']) == len(oracle) == 11, 'all_cuts')
    for expected, actual in zip(oracle, c['events']):
        key = expected['event']
        require(type(actual) is dict and actual.keys() == expected.keys(), 'closed_cut', key)
        for field, value in expected.items():
            code = {'due_A':'accepted_window', 'hours':'capacity_grant',
                    'approval':'current_authority', 'sends':'one_send' if expected['tick'] >= 5 else 'no_dispatch',
                    'credit_count':'credit_once', 'adjusted_usd':'posted_less_credit',
                    'atlas_usd':{'settle':'receipt_is_not_profit','reject':'withdraw_comparison'}.get(key,'model_basis'),
                    'portfolio_usd':'portfolio_as_known'}.get(field, field)
            require(same(actual[field], value), code, key)
    rows = {r['id']: ('missing' if r['response'] is None else
                       'timely' if r['response'] <= r['deadline'] else 'late') for r in roster}
    a = c['accounting']
    require(type(a) is dict and set(a) == {'offers','eligible','timely'}, 'roster_format')
    require(same(a['offers'], rows) and same(a['eligible'], len(rows)), 'frozen_eligible_roster')
    require(same(a['timely'], list(rows.values()).count('timely')), 'timely_count')
    return dict(verdict='PASS', case_sha256=CASE, plans=plans, downside_usd=losses,
                optional_usd=c['optional_usd'], replan=display(locked), events=oracle,
                accounting=a, readback=c['readback'], projections='matched')


def main():
    try:
        require(len(sys.argv) == 2, 'candidate_argument')
        raw = sys.stdin.buffer.read() if sys.argv[1] == '-' else Path(sys.argv[1]).read_bytes()
        report = check(parse(raw))
        print(json.dumps(report, indent=2))
    except Refusal as err:
        print(json.dumps(dict(verdict='FAIL', check=err.args[0], where=err.args[1])))
        return 1
    except (ValueError, KeyError, IndexError, TypeError, RecursionError, OSError):
        print(json.dumps(dict(verdict='FAIL', check='malformed_or_unreadable')))
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
