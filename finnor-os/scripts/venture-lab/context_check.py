"""Post-review diagnostic for false matches between purchase titles.

The shortlists and later matches have already been inspected. Restrict the
context diagnostic to original purchases. No outcome enters this computation.
"""
from pathlib import Path
import argparse
import numpy as np
from corpus import Encoder,read,write

def context(root):
    offers=read(root/'bundle-lock.json')
    original=read(root/'purchases.json')['early']
    if any(r['day']>='2025-07-01' for r in original):raise ValueError("Future observation")
    byid={r['id']:i for i,r in enumerate(original)}
    if len(byid)!=len(original):raise ValueError('Duplicate award')
    pages={}
    def passage(row):
        date=row['day']
        if date not in pages:
            pages[date]={r['id']:r for r in read(root/'awards'/(date+'.json'))['records']}
        r=pages[date][row['id']]
        if any(r[k]!=v for k,v in row.items()):raise ValueError("Stale award")
        return r['title']+'. '+r['body']
    x=Encoder(root)([passage(r) for r in original])
    buyers=np.array([r['buyer'].strip().lower() for r in original])
    results={}
    for offer in offers:
        left,right=([byid[row['id']] for row in offer[k]] for k in ('one','two'))
        # Require two *disjoint* cross-job pairs and four different buyers.
        # Each member must be in the other's top 5% by similarity vs different buyers.
        thresholds={}
        for i in left+right:
            other=buyers!=buyers[i]
            thresholds[i]=np.quantile(x[other]@x[i],.95)
        edges=[]
        for i in left:
            for j in right:
                score=x[i]@x[j]
                if buyers[i]!=buyers[j] and score>=max(thresholds[i],thresholds[j]):
                    edges.append((float(score),i,j))
        edges.sort(reverse=True)
        def compatible(a,b):
            return len({buyers[i] for i in a[1:]+b[1:]})==4
        chosen=next(([a,b] for a in edges for b in edges if compatible(a,b)),edges[:1])
        results[offer['topic']]=dict(supported=len(chosen)==2,edges=len(edges),
            witnesses=[dict(first=original[i]['id'],second=original[j]['id'],score=round(score,4),
                            threshold=round(float(max(thresholds[i],thresholds[j])),4)) for score,i,j in chosen])
    return results
if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('root',type=Path)
    a=p.parse_args()
    results=context(a.root)
    write(a.root/'context-check.json',results)
    for k,v in results.items():print(k,v['supported'],v['edges'])
