"""Transparent threshold calculation on historical public data. No financial forecast."""
from pathlib import Path
from itertools import combinations
from decimal import Decimal as D
import argparse, hashlib, json
from openpyxl import load_workbook

METROS={'GA':'Atlanta','MA':'Boston','IL':'Chicago','VA':'Culpeper','TX':'Dallas and Houston',
        'CO':'Denver','CA':'Los Angeles and Silicon Valley','FL':'Miami','PA':'Philadelphia','WA':'Seattle'}
HOME='https://www.eia.gov/electricity/data/state/'
FILES={'sales':HOME+'xls/861/HS861%202010-.xlsx','emissions':HOME+'emission_annual.xlsx','gen':HOME+'annual_generation_state.xlsx'}

def table(folder):
    rows={y:{s:{} for s in METROS} for y in (2024,2025)}
    for field in FILES:
        sheet=load_workbook(folder/(field+'.xlsx'),read_only=True,data_only=True).worksheets[0]
        for row in sheet.iter_rows(values_only=True):
            year,state=row[:2]
            if year not in rows or state not in METROS:continue
            if field=='sales':
                price=D(str(row[9]))*10
                # Independent cross-check with revenues (thousands of dollars) and sales.
                if abs(price-D(str(row[6]))*1000/D(str(row[7])))>D('.11'):raise ValueError('Unexpected price units')
                val=price
            else:
                if row[2]!='Total Electric Power Industry' or row[3]!=('All Sources' if field=='emissions' else 'Total'):continue
                val=D(str(row[4]))
            if field in rows[year][state] or not val.is_finite() or val<=0:raise ValueError('Invalid source value')
            rows[year][state][field]=val
    for year in rows:
        for s,row in rows[year].items():
            row['rate']=row['emissions']/row['gen']
    return rows

def compare(rows,a,b,carbon):
    x,y=rows[a],rows[b]
    cash=x['sales']-y['sales']
    emissions=x['rate']-y['rate']
    score=cash+carbon*emissions
    direction=0 if cash*score>=0 else (1 if score>0 else -1)
    return {'cashDifference':float(cash),'emissionsDifference':float(emissions),
            'threshold':float(-cash/emissions) if emissions*cash<0 else None,
            'direction':direction,'scoreDifference':float(score)}

def compare_years(rows,carbon):
    pairs=[]
    for a,b in combinations(sorted(rows[2024]),2):
        early,late=(compare(rows[t],a,b,D(carbon)) for t in (2024,2025))
        pairs.append(dict(a=a,b=b,early=early,late=late))
    flags=[p for p in pairs if p['early']['direction']]
    kept=sum(p['early']['direction']==p['late']['direction'] for p in flags)
    return dict(carbon=carbon,flagged=len(flags),persisted=kept,
                added=sum(not p['early']['direction'] and bool(p['late']['direction']) for p in pairs),
                screenPassed=len(flags)>=3 and kept*2>len(flags),pairs=pairs)
if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('folder',type=Path);p.add_argument('output',type=Path)
    a=p.parse_args()
    rows=table(a.folder)
    snapshots={n:dict(url=url,sha256=hashlib.sha256((a.folder/(n+'.xlsx')).read_bytes()).hexdigest()) for n,url in FILES.items()}
    report=dict(sources=snapshots,metros=METROS,inputs=rows,results=[compare_years(rows,n) for n in (75,100)])
    for r in report['results']:
        print({k:v for k,v in r.items() if k!='pairs'})
        print([(q['a'],q['b'],round(q['early']['threshold'],2),q['late']['direction']) for q in r['pairs'] if q['early']['direction']])
    a.output.write_text(json.dumps(report,default=float,indent=2)+'\n')
