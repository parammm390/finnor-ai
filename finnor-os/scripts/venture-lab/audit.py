"""Forward checks. Evaluate original claims and retain failed matches."""
from pathlib import Path
from collections import Counter
import argparse, json, re, random
from corpus import read, write, sha
from discover import inputs
from awards import LICENCE

def lock(folder, report):
    files={'ideas':folder/'ideas.json','decisions':folder/'disposition.json',
           'plan':folder/'design.md','discovery':report}
    if {k:sha(v.read_bytes()) for k,v in files.items()}!=read(folder/'lock.json'):
        raise ValueError('Input changed after proposal freeze')
    discovery=read(report)
    ids=[i['id'] for i in read(files['ideas'])]+list(read(files['decisions']))
    if sorted(ids)!=sorted({i['id'] for i in discovery['candidates']}):
        raise ValueError('Missing or repeated dispositions')
    return discovery,read(files['ideas'])

def future_test(report,pre,future):
    rows,x=inputs(pre); after,y=inputs(future)
    cutoff=report['cutoff']
    if report['hashes']!={f:sha((pre/f).read_bytes()) for f in ('vectors.npy','records.json')}:
        raise ValueError('Original corpus changed')
    if any(r['date']<=cutoff for r in after) or any(r['date']>cutoff for r in rows):
        raise ValueError('Date leakage')
    index={r['id']:i for i,r in enumerate(rows)}
    pool={}
    for j,r in enumerate(after):
        if r['role']=='constraint':pool.setdefault(r['issuer'],[]).append(j)
    seed=random.Random(41)
    def check(e):
        if rows[index[e['id']]]!=e:raise ValueError('Reference changed')
        scores=y@x[index[e['id']]]
        def best(issuer):
            if issuer not in pool:return None
            k=max(pool[issuer],key=lambda z:scores[z])
            return dict(issuer=after[k]['ticker'],id=after[k]['id'],url=after[k]['url'],date=after[k]['date'],
                        exact=after[k]['text']==e['text'],meets=bool(scores[k]>=.70),score=round(float(scores[k]),4))
        other=seed.choice(sorted(set(pool)-{e['issuer']}))
        return dict(ticker=e['ticker'],source=e['id'],same=best(e['issuer']),comparison=best(other))
    detail={c['id']:[check(r) for r in c['evidence'][:2]] for c in report['candidates']}
    tests=sum(detail.values(),[])
    observed=[row for row in tests if row['same']]
    return dict(total=len(tests),available=len(observed),matched=sum(r['same']['meets'] for r in observed),
                exact=sum(r['same']['exact'] for r in observed),
                comparison=sum(r['comparison']['meets'] for r in observed),rows=detail)

def purchases(offers,folder,cutoff):
    pages=read(folder/'index.json')
    notices={}
    for day in pages:
        if day.get('error'):continue
        page=read(folder/(day['day']+'.json'))
        if page['sha256']!=day['sha256'] or len(page['records'])!=day['size']:
            raise ValueError('Wrong sample page')
        for r in page['records']:
            if r['day']<=cutoff or r['day']!=day['day']:raise ValueError('Invalid purchase date')
            notices.setdefault(r['ocid'],r)
    def any_term(terms,text):
        return any(re.search(r'\b'+re.escape(t),text) for t in terms)
    def distill(r):
        return {k:r[k] for k in ('id','title','buyer','url','day')}
    outcomes={}
    for o in offers:
        category=[]; narrow=[]
        for r in notices.values():
            text=(r['title']+' '+r['body']).lower()
            if any_term(o['category'],text):
                category.append(distill(r))
                if all(any_term(g,text) for g in o['specific']):narrow.append(distill(r))
        outcomes[o['id']]=dict(related=len(category),strict=len(narrow),buyers=len({r['buyer'] for r in category}),
                               examples=category[:3],matches=narrow)
    return dict(total=len(notices),days=sum('error' not in r for r in pages),attempted=len(pages),
                capped=sum(r.get('truncated',False) for r in pages),attribution='Contains public sector information licensed under the Open Government Licence v3.0.',
                licence=LICENCE,rows=outcomes)

if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('root',type=Path)
    p.add_argument('output',type=Path)
    a=p.parse_args()
    report,ideas=lock(Path(__file__).with_name('studies'),a.root/'frozen.json')
    filings=future_test(report,a.root/'base',a.root/'future')
    orders=purchases(ideas,a.root/'awards',report['cutoff'])
    print({k:v for k,v in filings.items() if k!='rows'})
    print({k:v for k,v in orders.items() if k!='rows'})
    for o in ideas:
        m=orders['rows'][o['id']]
        print(o['title'],m['related'],m['strict'],[r['id'] for r in m['matches']])
    write(a.output,dict(filings=filings,purchases=orders))
