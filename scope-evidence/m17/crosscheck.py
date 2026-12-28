"""Second finite proof. Enumerate hourly strings including idle, independently of start vectors."""
from itertools import product
from pathlib import Path
import json
import sys

case = json.loads(Path('inputs/case.json').read_text())
result = json.loads(Path(sys.argv[1]).read_text())
jobs = {job['id']:job for job in case['jobs']}
for name, limit, a_due in [('neither',3,2),('hours',5,2),('window',3,5),('both',5,5)]:
    def fits(word):
        for k, job in jobs.items():
            if k in word:
                d = job['duration']
                if word.count(k) != d or k*d not in word or word.rindex(k)+1 > (a_due if k=='A' else job['due']):
                    return False
        return True
    feasible = {}
    for hours in product('.ABCD',repeat=limit):
        word = ''.join(hours)
        if fits(word):
            feasible[word] = sum(job['usd'] for k,job in jobs.items() if k in word)
    best = max(feasible.values())
    winners = sorted(w for w,v in feasible.items() if v == best)
    p = result['plans'][name]
    schedules = sorted(' '.join(f'{k}@{w.index(k)+1}' for k in dict.fromkeys(w) if k!='.') for w in winners)
    actual = [len(feasible),best,schedules]
    expected = [p['feasible'],p['best_usd'],p['optimal']]
    if expected != actual or feasible['.'*limit] != 0:
        raise SystemExit(f'Crosscheck failed for {name}')
    print(json.dumps(dict(case=name, examined=5**limit, winners=winners, expected=expected, observed=actual)))
