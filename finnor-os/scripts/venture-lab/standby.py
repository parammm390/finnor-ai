"""Capacity sharing screen. Units are hundredths of reported tons."""
from collections import defaultdict
from decimal import Decimal
from pathlib import Path
import argparse, csv, hashlib, json, math

URL='https://data.cityofnewyork.us/resource/ebb7-mvp5.csv?$limit=50000'
MONTHS=[f'{year}-{m:02d}' for year in range(2019,2026) for m in range(1,13)]
def month(totals,caps,cut=3):
    if len(totals)!=len(caps) or not caps or min(totals+caps)<0 or not 0<=cut<=100:raise ValueError('Invalid capacity')
    allowance=sum(caps)
    reduced=allowance*(100-cut)//100
    total=sum(totals)
    return dict(reserved=allowance,budget=reduced,actual=total,individual=sum(max(0,x-y) for x,y in zip(totals,caps)),
                together=max(0,total-allowance),reduced=max(0,total-reduced))
def study(file,column='papertonscollected'):
    book=defaultdict(dict)
    with file.open(encoding='utf-8-sig') as data:
        for row in csv.DictReader(data):
            year,m=[int(t) for t in row['month'].split('/')]
            if year<2019 or year>2025: continue
            k=(row['borough'].strip(),int(row['communitydistrict']))
            stamp=f'{year}-{m:02d}'
            if stamp in book[k]:raise ValueError('Duplicate district month')
            if not row[column]:continue
            v=Decimal(row[column])*100
            if v!=int(v) or v<0:raise ValueError('Unexpected unit')
            book[k][stamp]=int(v)
    valid={k:b for k,b in book.items() if set(b)==set(MONTHS)}
    if not valid:raise ValueError('No complete districts')
    rows=[]
    for borough in sorted(set(b for b,_ in valid)):
        keys=sorted(k for k in valid if k[0]==borough)
        caps=[sorted(valid[k][m] for m in MONTHS[:60])[math.ceil(60*.90)-1] for k in keys]
        tests=[]
        for m in MONTHS[60:]:
            totals=[valid[k][m] for k in keys]
            tests.append(dict(month=m,totals=totals,**month(totals,caps)))
        totals={k:sum(t[k] for t in tests) for k in ('individual','reduced','actual','reserved','budget','together')}
        rows.append(dict(borough=borough,districts=[k[1] for k in keys],caps=caps,tests=tests,**totals))
    total={k:sum(t[k] for t in rows) for k in ('individual','reduced','actual','reserved','budget','together')}
    return dict(url=URL,sha256=hashlib.sha256(file.read_bytes()).hexdigest(),districts=len(valid),
                excluded=[k for k in book if k not in valid],unit='hundredths of a ton',rows=rows,**total,
                passed=total['individual']>0 and total['reduced']*2<=total['individual'] and
                       all(r['reduced']<=r['individual'] for r in rows))
if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('source',type=Path);p.add_argument('output',type=Path)
    p.add_argument('--column',choices=['papertonscollected','mgptonscollected'],default='papertonscollected')
    a=p.parse_args()
    result=study(a.source,a.column)
    print({k:v for k,v in result.items() if k!='rows'})
    for r in result['rows']:print(r['borough'],r['individual']/100,r['reduced']/100)
    a.output.write_text(json.dumps(result,indent=2)+'\n')
