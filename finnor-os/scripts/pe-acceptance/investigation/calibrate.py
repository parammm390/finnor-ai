"""Train strictly before each forecast cut. Each subsequent fit may use previously scored cohorts."""
import json
import sys
import time
import hashlib
import subprocess
from pathlib import Path
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.ensemble import ExtraTreesClassifier, RandomForestClassifier, HistGradientBoostingClassifier
from sklearn.metrics import brier_score_loss
from sklearn.model_selection import StratifiedKFold, cross_val_predict
from sklearn.base import clone

folder = Path(sys.argv[1])
if sys.argv[2:] not in ([], ['parity'], ['followup']):
    raise ValueError('Unknown experiment')
parity = sys.argv[2:] == ['parity']
follow = sys.argv[2:] == ['followup']
period = 2024 if parity else 2022 if follow else 2018
if any((folder / f'{y}-outcomes.json').exists() for y in (2018,2022,2024) if y >= period):
    raise ValueError('Use a fresh experiment directory before grading')


def read(name):
    return json.loads((folder / name).read_bytes())


training = [y for y in (2016,2018,2022) if y < period]
# Check raw cuts again at the estimator boundary, including the historical labels.
# Only the digest file is read for later outcomes.
cuts = json.loads(Path(__file__).with_name('cuts.json').read_bytes())
for name, pin in cuts.items():
    if name == 'reserve.json' or int(name[:4]) in training or (name.startswith(str(period)) and 'outcomes' not in name):
        if hashlib.sha256((folder / name).read_bytes()).hexdigest() != pin:
            raise ValueError('Unexpected input cut ' + name)
labels = {k:v for year in training for k,v in read(f'{year}-outcomes.json').items()}
train = [r for year in training for r in read(f'{year}-inputs.json') if r['case'] in labels]
y = np.array([int(labels[r['case']]['cash']) < 0 for r in train], dtype=int)


def features(r):
    f = {k: int(v) for k,v in r['facts'].items()}
    a, c, n = f['assets'], f['operatingCash'], f['netIncome']
    wc = f['currentAssets'] - f['currentLiabilities']
    return [np.clip(value / a, -2, 2) for value in (c, n, wc, f['liabilities'], n-c)] + [int(c < 0), int(n < 0), int(wc < 0), np.log10(a)]


def shaped(z):
    # Preserve magnitude around the cash and earnings breakpoints while
    # compressing tails. Ratios alone erase the distinction between a tiny
    # shortfall and a structural cash burn when both get a large sign weight.
    return list(z) + [np.arcsinh(20 * z[j]) for j in (0,1,2,4)] + [z[5]*z[6], z[5]*z[7]]


x = np.array([features(r) for r in train])
models = {
    'prior sign': None,
    'logistic': LogisticRegression(max_iter=2000, C=1),
    'extra trees': ExtraTreesClassifier(n_estimators=300, min_samples_leaf=5, random_state=115),
    'random forest': RandomForestClassifier(n_estimators=300, min_samples_leaf=5, random_state=115),
    'boosted trees': HistGradientBoostingClassifier(max_iter=60, max_leaf_nodes=5, random_state=115),
}
folds = StratifiedKFold(5, shuffle=True, random_state=115)
predictions = {k: cross_val_predict(clone(m), x, y, cv=folds, method='predict_proba')[:, 1] if m is not None else x[:,5]
               for k,m in models.items()}
scores = {k: brier_score_loss(y, v) for k,v in predictions.items()}
winner = min(scores, key=scores.get)
# The candidate is an auditable logistic score with bounded ratios. Select regularization only on past folds.
design = np.array([shaped(row) for row in x]) if follow else x
search = {c: brier_score_loss(y, cross_val_predict(LogisticRegression(max_iter=2000, C=c), design, y,
          cv=folds, method='predict_proba')[:,1]) for c in (.01, .1, 1, 10, 100)}
c = min(search, key=search.get)
fit = LogisticRegression(max_iter=2000, C=c).fit(design,y)
calibration = {'intercept': float(fit.intercept_[0]), 'coefficients': fit.coef_[0].tolist()}
print({'rows':len(y), 'events':int(sum(y)), 'cv':scores, 'winner':winner, 'C':c, 'candidate':calibration})
prefix = 'parity-' if parity else 'followup-' if follow else ''
if not parity:
    (folder / (prefix + 'model.json')).write_text(json.dumps(calibration, indent=2)+'\n')
(folder / (prefix + 'cv.json')).write_text(json.dumps({'cv':scores,'C':c,'regularization':search,'winner':winner}, indent=2)+'\n')
if models[winner] is not None:
    models[winner].fit(x,y)
if parity:
    if winner not in ['random forest','extra trees']:
        raise ValueError('Tree export unavailable for selected comparator')
    trees = []
    for estimator in models[winner].estimators_:
        tree = estimator.tree_
        trees.append({'left':tree.children_left.tolist(),'right':tree.children_right.tolist(),
                      'feature':tree.feature.tolist(),'split':tree.threshold.tolist(),'value':tree.value[:,0,1].tolist()})
    (folder / 'parity-trees.json').write_text(json.dumps(trees))
    start = time.perf_counter_ns()
    matrix = np.array([features(r) for r in read('2024-inputs.json')])
    predicted = models[winner].predict_proba(matrix)[:,1]
    batch_ms = (time.perf_counter_ns() - start) / 1e6
    (folder / 'parity-python-ms.json').write_text(json.dumps(batch_ms))
rows = []
candidate = []
for r in read(f'{period}-inputs.json'):
    start = time.perf_counter_ns()
    z = features(r)
    p = float(models[winner].predict_proba([z])[0,1]) if models[winner] is not None else float(z[5])
    rows.append({'case': r['case'], 'p': p, 'ms': (time.perf_counter_ns()-start)/1e6,
                 'cashGap': str(int(r['facts']['netIncome'])-int(r['facts']['operatingCash'])),
                 'wc': str(int(r['facts']['currentAssets'])-int(r['facts']['currentLiabilities']))})
    if follow:
        start = time.perf_counter_ns()
        score = float(fit.predict_proba([shaped(features(r))])[0,1])
        candidate.append({'case':r['case'],'p':score,'ms':(time.perf_counter_ns()-start)/1e6})
with (folder / (prefix + 'baseline.json')).open('x') as out:
    json.dump(rows, out)
if parity:
    subprocess.run(['node', str(Path(__file__).with_name('parity.mjs')), str(folder)],check=True)
    results = read('parity-candidate.json')
    if len(results) != len(rows) or any(r['case'] != b['case'] or abs(r['p']-b['p'])>1e-12 or abs(r['p']-q)>1e-12
            for r,b,q in zip(results,rows,predicted)):
        raise ValueError('Estimator disagreement')
if follow or parity:
    def sha(name):
        return hashlib.sha256((folder / name).read_bytes()).hexdigest()
    if follow:
        with (folder / 'followup-candidate.json').open('x') as out:
            json.dump(candidate,out)
    files = [f'{period}-inputs.json', f'{period}-custody.json'] + [prefix + k + '.json' for k in ('cv','baseline','candidate')]
    files += ['parity-trees.json','parity-python-ms.json','parity-node-ms.json'] if parity else ['followup-model.json']
    lock = {'files':{k:sha(k) for k in files},'threshold':0.2,'missedCost':4,'falseAlarmCost':1,'deadlineMs':1000,
            'externalSpendLimitUsd':0,'count':len(rows),'cutoff':f'{period}-04-01T00:00:00-04:00'}
    with (folder / (prefix+'lock.json')).open('x') as out:
        json.dump(lock,out)
    print(prefix+'lock',sha(prefix+'lock.json'))
