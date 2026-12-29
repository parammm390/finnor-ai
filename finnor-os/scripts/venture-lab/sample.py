"""Deterministic second cohort. No industry filters or named additions."""
from pathlib import Path
from hashlib import sha256
import json,sys

def sample(catalogue,prior):
    rows=list(catalogue.values())
    excluded={r['cik_str'] for r in rows if r['ticker'] in prior}
    eligible={}
    for r in rows[:500]:
        if r['cik_str'] not in excluded:
            eligible.setdefault(r['cik_str'],r['ticker'])
    ids=sorted(eligible,key=lambda cik:sha256(f"centropy-transfer-1/{cik}".encode()).digest())
    return [eligible[k] for k in ids[:50]]

if __name__=='__main__':
    prior=Path(__file__).with_name('companies.txt').read_text().split()
    print(' '.join(sample(json.loads(Path(sys.argv[1]).read_text()),prior)))
