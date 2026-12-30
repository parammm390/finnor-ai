"""Copy only the public and synthetic data needed to run the offline studies."""
from hashlib import sha256
from pathlib import Path
import json, sys
from markets import encode

LOCKED=('frozen','new','market-lock','bundle-lock')
REPORTS=('edgar/manifest','second/manifest','audit','markets','ground','hotel','capital',
         'standby','standby-mgp','redesign','redesign-mgp','purchases','context-check','signed')
MODEL=('automatic','unseen','offers')

def make(work,out):
    out.mkdir(parents=True,exist_ok=False)
    hashes={}
    def put(name,raw):
        f=out/name
        f.parent.mkdir(parents=True,exist_ok=True)
        f.write_bytes(raw)
        hashes[name]=sha256(raw).hexdigest()
    for name in [k+'.json' for k in LOCKED]+[k+'.jsonl' for k in MODEL]:
        put(name,(work/name).read_bytes())
    for key in REPORTS:
        name=key+'.json'
        report=json.loads((work/name).read_text())
        if key=='hotel':
            report.pop('weights')
            report.pop('days')
        if key=='capital':
            for r in report['results']:r.pop('pairs')
        if key.startswith('standby'):
            for r in report['rows']:
                for t in r['tests']:t.pop('totals')
        if key=='purchases':
            # One notice per line, preserving the officially attributed title,
            # buyer name and publication link. No descriptions or contacts.
            lines=[]
            for label,rows in report.items():
                items=',\n'.join(json.dumps(r,ensure_ascii=False,separators=(',',':')) for r in rows)
                lines.append(json.dumps(label)+':[\n'+items+'\n]')
            raw=('{'+',\n'.join(lines)+'}\n').encode()
        else:raw=(json.dumps(report,ensure_ascii=False,indent=2)+'\n').encode()
        put(name,raw)
    (out/'checksums.json').write_bytes(encode(hashes))
if __name__=='__main__':make(Path(sys.argv[1]),Path(sys.argv[2]))
