"""Make an isolated numeric review form or score a separately returned record.
No identity, model forecast or subsequent outcome goes into the HTML.
"""
from pathlib import Path
import hashlib
import json
import math
import sys

here = Path(__file__).parent
pins = json.loads((here/'cuts.json').read_text())


def load(root, name):
    raw = (root/name).read_bytes()
    if hashlib.sha256(raw).hexdigest() != pins[name]:
        raise ValueError('Unrecognized cut')
    return json.loads(raw)


def validate(rows, cases):
    if not isinstance(rows, dict) or not rows:
        raise ValueError('No review')
    for index, item in rows.items():
        if not index.isdecimal() or str(int(index)) != index or int(index) >= len(cases):
            raise ValueError('Invalid case number')
        if not isinstance(item, dict) or set(item) != {'probability','challenge','reverse','elapsedSeconds'}:
            raise ValueError('Invalid fields')
        for key in ['challenge','reverse']:
            if not isinstance(item[key],str) or not 1 <= len(item[key].strip()) <= 2000:
                raise ValueError('Reasons required')
        p, seconds = item['probability'], item['elapsedSeconds']
        if type(seconds) not in (int,float) or not math.isfinite(seconds) or seconds < 0:
            raise ValueError('Invalid elapsed time')
        if p is not None and (type(p) not in (int,float) or not 0 <= p <= 1):
            raise ValueError('Invalid probability')


def main(mode, folder, file):
    root = Path(folder)
    cases = load(root, '2018-inputs.json')
    fields = ['netIncome','operatingCash','currentAssets','currentLiabilities','assets','liabilities']
    if mode == 'form':
        # Restrict the serializer to unscaled USD integers expressed as strings.
        values = [[str(int(case['facts'][key])) for key in fields] for case in cases]
        source = (here/'review.html').read_text()
        with Path(file).open('x') as out:
            out.write(source.replace('/*FROZEN_FACTS*/[]',json.dumps(values)))
        return
    if mode != 'score':
        raise ValueError('Use form or score')
    raw = Path(file).read_bytes()
    doc = json.loads(raw)
    if doc.get('version') != 'cash-review-2018-v1':
        raise ValueError('Unknown form')
    rows = doc['answers']
    validate(rows,cases)
    labels = load(root, '2018-outcomes.json')
    loss = []
    cells = [0]*4
    missing = abstain = 0
    for index, item in rows.items():
        code = cases[int(index)]['case']
        p = item['probability']
        if p is None:
            abstain += 1
        elif code not in labels:
            missing += 1
        else:
            event = int(labels[code]['cash']) < 0
            loss.append((p-event)**2)
            cells[(0 if event else 2)+int(p < .2)] += 1
    print(json.dumps(dict(recordSha256=hashlib.sha256(raw).hexdigest(), total=len(cases),
        unanswered=len(cases)-len(rows), abstained=abstain, forecastWithoutLabel=missing, scored=len(loss),
        brier=math.fsum(loss)/len(loss) if loss else None, classificationTP_FN_FP_TN=cells,
        penaltyUnits=4*cells[1]+cells[2] if loss else None,
        recordedElapsedSeconds=sum(item['elapsedSeconds'] for item in rows.values()),
        qualification='Self-recorded time. No identity, independence or cost attestation.'),indent=2))


if __name__ == '__main__':
    main(*sys.argv[1:])
