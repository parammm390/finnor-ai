"""Freeze SEC statement inputs before reading any forward outcomes. Standard library only."""
import csv
import hashlib
import io
import json
import sys
import zipfile
from collections import defaultdict
from decimal import Decimal
from pathlib import Path

PINS = {
    2024: '94c7894b00903f8ff7186c4250ba1c1daa1bde8b3a0b26fae68f72608b2ffc9b',
    2025: '4386e7057cc216b6fc729d8f957998acb831d29be7b16f6d8ed0f6b1ab74eba5',
    2022: '2ebeef77727a383f878bc28ff22498fd292a8dbab04216877b4b130ca00c1520',
    2023: '479638c1be4088fa2ae42d2947468913eaff5ad0f093c412ba4340af8a8f791e',
    2016: '5c89a6badede1b47ab540913c7484795c7fc4c2a4672ac601b34b8c0afe5a698',
    2017: 'ffb6989983c4c9f87e2f39166b20e4a21f024f0fe1adccc199e08da5fc94a915',
    2018: 'f7f0083d28779ff373cd097ded88d5408eae9cc178f89014ca3ed8b24dc84185',
    2019: '49f6f0a00b6f1792d22893a3e261f7a329377048eb826079f1a16c7895b76d9d',
}
FLOWS = {'NetCashProvidedByUsedInOperatingActivities': 'operatingCash', 'NetIncomeLoss': 'netIncome'}
STOCKS = {'Assets': 'assets', 'Liabilities': 'liabilities', 'AssetsCurrent': 'currentAssets',
          'LiabilitiesCurrent': 'currentLiabilities'}
TAGS = FLOWS | STOCKS
CASH = 'operatingCash'


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def bucket(cik):
    # Disjoint issuers even between training and evaluation. Reserve before availability of labels.
    return int(digest('finnor/issuer/v1/' + cik)[:8], 16) % 10


def read_filing(folder, year, outcome=False):
    path = folder / f'{year}q1.zip'
    with path.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != PINS[year]:
            raise ValueError(f'Unrecognized SEC archive {year}')
    period = f'{year-1}1231'
    with zipfile.ZipFile(path) as z:
        submissions = {}
        with z.open('sub.txt') as raw:
            for row in csv.DictReader(io.TextIOWrapper(raw, encoding='latin1'), delimiter='\t', quoting=csv.QUOTE_NONE):
                if (row['form'] != '10-K' or row['period'] != period or row['fp'] != 'FY'
                        or not f'{year}0101' <= row['filed'] <= f'{year}0331'
                        or not f'{year}-01-01' <= row['accepted'][:10] <= f'{year}-03-31'
                        or row['nciks'] != '1'):
                    continue
                cik = row['cik']
                if cik not in submissions or (row['accepted'], row['adsh']) < (submissions[cik]['accepted'], submissions[cik]['adsh']):
                    submissions[cik] = row
        allowed = {s['adsh'] for s in submissions.values()}
        data = defaultdict(lambda: defaultdict(set))
        with z.open('num.txt') as raw:
            header = raw.readline().decode().split()[:10]
            if header != 'adsh tag version ddate qtrs uom segments coreg value footnote'.split():
                raise ValueError('Unknown NUM layout')
            for line in raw:
                fields = line.decode('latin1').rstrip('\r\n').split('\t')
                adsh, tag, version, date, qtrs, unit, segments, coreg, value = fields[:9]
                if (adsh not in allowed or tag not in TAGS or not version.startswith('us-gaap/')
                        or segments or coreg or date != period or unit != 'USD' or not value
                        or qtrs != ('4' if tag in FLOWS else '0') or (outcome and TAGS[tag] != CASH)):
                    continue
                data[adsh][TAGS[tag]].add(Decimal(value))
    for cik, sub in sorted(submissions.items()):
        metrics = data[sub['adsh']]
        keys = [CASH] if outcome else sorted(TAGS.values())
        if any(len(metrics[k]) != 1 for k in keys):
            continue
        facts = {k: next(iter(metrics[k])) for k in keys}
        if any(v != int(v) or abs(v) >= 10**16 for v in facts.values()):
            continue
        if not outcome and (facts['assets'] <= 0 or any(facts[k] < 0 for k in STOCKS.values())):
            continue
        yield cik, sub['adsh'], sub['accepted'], {k: str(int(v)) for k,v in facts.items()}


def save(path, value):
    with path.open('x') as out:
        json.dump(value, out, sort_keys=True, separators=(',', ':'))
    print(path.name, len(value), hashlib.sha256(path.read_bytes()).hexdigest(), flush=True)


def freeze(folder, out, year):
    rows, key, reserve = [], {}, []
    seen = {s['cik'] for y in (2016,2018,2022) if y < year for s in
            json.loads((out / f'{y}-custody.json').read_bytes()).values()} if year >= 2022 else set()
    for cik, adsh, accepted, facts in read_filing(folder, year):
        split = bucket(cik)
        if year >= 2022 and (cik in seen or split == 9):
            continue
        if (year == 2016 and split >= 5) or (year == 2018 and split < 5):
            continue
        if year == 2018 and split >= 9:
            reserve.append(digest(adsh))
            continue
        case = digest(f'finnor/{year}/{adsh}')
        rows.append({'case': case, 'facts': facts})
        key[case] = {'cik': cik, 'accession': adsh, 'acceptedEastern': accepted}
    if year == 2018:
        save(out / 'reserve.json', reserve)
        if len(rows) < 100:
            raise ValueError('Fewer than 100 distinct issuers')
    save(out / f'{year}-inputs.json', sorted(rows, key=lambda row: row['case']))
    save(out / f'{year}-custody.json', key)


def labels(folder, out, year):
    key = json.loads((out / f'{year}-custody.json').read_text())
    eligible = {v['cik']: k for k,v in key.items()}
    result = {}
    for cik, adsh, accepted, facts in read_filing(folder, year + 1, True):
        if cik in eligible:
            result[eligible[cik]] = {'accession': adsh, 'acceptedEastern': accepted, 'cash': facts[CASH]}
    save(out / f'{year}-outcomes.json', result)


if __name__ == '__main__':
    mode, source, output = sys.argv[1:]
    root, folder = Path(output), Path(source)
    root.mkdir(parents=True, exist_ok=True)
    if mode == 'train':
        freeze(folder, root, 2016)
        labels(folder, root, 2016)
    elif mode == 'freeze':
        freeze(folder, root, 2018)
    elif mode == 'parity':
        freeze(folder, root, 2024)
    elif mode == 'parity-grade':
        if not (root / 'parity-lock.json').is_file():
            raise ValueError('Seal predictions first')
        labels(folder, root, 2024)
    elif mode == 'followup':
        freeze(folder, root, 2022)
    elif mode == 'followup-grade':
        if not (root / 'followup-lock.json').is_file():
            raise ValueError('Seal follow-up predictions first')
        labels(folder, root, 2022)
    elif mode == 'grade':
        if not (root / 'locked.json').is_file():
            raise ValueError('Seal predictions first')
        labels(folder, root, 2018)
    else:
        raise ValueError('Use train, freeze or grade')
