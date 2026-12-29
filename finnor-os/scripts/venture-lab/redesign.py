"""Freeze the reservation allocation before opening later months."""
from decimal import Decimal
from pathlib import Path
from standby import study, month
import argparse,csv,json

def apportion(total,weights):
    if any(n<=0 for n in weights) or total<0:raise ValueError('Positive weights required')
    w=sum(weights)
    q=[(total*n)//w for n in weights]
    order=sorted(range(len(q)),key=lambda i:-(total*weights[i]%w))
    for k in order[:total-sum(q)]:q[k]+=1
    return q

def evaluate(file,column='papertonscollected'):
    old=study(file,column)
    if old['districts']!=59 or old['excluded']:raise ValueError('Population changed')
    areas=old['rows']
    flat=[a['tests'][0]['budget'] for a in areas]
    peak=apportion(sum(flat),[max(t['actual'] for t in a['tests']) for a in areas])
    mean=apportion(sum(flat),[sum(t['actual'] for t in a['tests']) for a in areas])
    names=['independent','flat','peak','mean']
    future={}
    with file.open(encoding='utf-8-sig') as f:
        for r in csv.DictReader(f):
            y,m=[int(t) for t in r['month'].split('/')]
            if y!=2026 or not 1<=m<=10:continue
            k=(r['borough'].strip(),int(r['communitydistrict']),m)
            v=Decimal(r[column])*100
            if k in future or v!=int(v) or v<0:raise ValueError('Invalid or duplicate volume')
            future[k]=int(v)
    if len(future)!=590:raise ValueError('Need exactly ten complete months for 59 districts')
    results=[]
    for i,a in enumerate(areas):
        records=[]
        for m in range(1,11):
            raw=[future[a['borough'],d,m] for d in a['districts']]
            base=month(raw,a['caps'])
            records.append(dict(month=m,actual=sum(raw),independent=base['individual'],flat=base['reduced'],
                        peak=max(0,sum(raw)-peak[i]),mean=max(0,sum(raw)-mean[i])))
        sums={k:sum(r[k] for r in records) for k in names}
        results.append(dict(borough=a['borough'],reserved=dict(flat=flat[i],mean=mean[i],peak=peak[i]),records=records,**sums))
    sums={k:sum(r[k] for r in results) for k in names}
    passed=sums['independent']>0 and sums['peak']<sums['flat'] and sums['peak']*2<=sums['independent'] and all(
        r['peak']<=r['independent'] for r in results)
    return dict(rows=results,unit=old['unit'],passed=passed,monthlyBudget=sum(flat),**sums)
if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('source',type=Path);p.add_argument('output',type=Path)
    p.add_argument('--column',choices=['papertonscollected','mgptonscollected'],default='papertonscollected')
    a=p.parse_args()
    result=evaluate(a.source,a.column)
    a.output.write_text(json.dumps(result,indent=2)+'\n')
    print({k:v for k,v in result.items() if k!='rows'})
    for r in result['rows']:print(r['borough'],r['independent']/100,r['flat']/100,r['peak']/100,r['mean']/100)
