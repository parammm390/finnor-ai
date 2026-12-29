"""Offline reconfirmation queue. The ranking function cannot see booking outcomes."""
from collections import defaultdict, Counter
from datetime import date,timedelta
from itertools import chain
from pathlib import Path
from bisect import bisect_left
import argparse, csv, hashlib, json, random, calendar, math

URL='https://raw.githubusercontent.com/rfordatascience/tidytuesday/main/data/2020/2020-02-11/hotels.csv'
SOURCE_SHA='7c2ae42a7353905ea136e5c2287f17c92c5435826598bfbb8491c6f0c7b1fc06'
def key(prop,day,lead):
    return (prop,bisect_left([7,14,30,60,90,180,365],lead),day.weekday(),(day.month-1)//3)

def extract(row):
    lead=int(row['lead_time'])
    day=date(int(row['arrival_date_year']),list(calendar.month_name).index(row['arrival_date_month']),int(row['arrival_date_day_of_month']))
    stamp=date.fromisoformat(row['reservation_status_date'])
    status=row['reservation_status']
    if status not in ('Canceled','Check-Out','No-Show'):raise ValueError('Unknown status')
    if lead<3:return 'short'
    if status=='Canceled' and stamp<day-timedelta(days=3):return 'gone'
    if status=='Canceled' and stamp>day:return 'ambiguous'
    return (row['hotel'],day,lead,1 if status=='Canceled' else 2 if status=='No-Show' else 0)

def fit(training):
    counts=defaultdict(lambda:[0,0])
    for prop,d,lead,outcome in training:
        group=key(prop,d,lead)
        for k in [group[:1],group[:2],group]:
            counts[k][0]+=int(outcome>0);counts[k][1]+=1
    return dict(counts)

def predict(weights,prop,day,lead):
    group=key(prop,day,lead)
    if group[:1] not in weights:raise ValueError('Property missing from training')
    prior=.05
    for k in [group[:1],group[:2],group]:
        pos,n=weights.get(k,[0,0])
        prior=(pos+30*prior)/(n+30)
    return prior

def queue(weights,prop,day,lead_times):
    # The caller assigns a neutral order for ties. No booking status, identity,
    # special request, protected trait, assigned room or future change is used.
    prob=[predict(weights,prop,day,l) for l in lead_times]
    return sorted(range(len(prob)),key=lambda i:-prob[i])

def test(weights,holdout):
    groups=defaultdict(list)
    for prop,day,lead,result in holdout:groups[prop,day].append((lead,result))
    # The original CSV is partially outcome-sorted. Break ties in a repeatable random order.
    by_prop=defaultdict(lambda:defaultdict(Counter))
    by_date=defaultdict(Counter)
    for (prop,day),batch in sorted(groups.items()):
        random.Random('centropy-1-'+prop+day.isoformat()).shuffle(batch)
        leads=[r[0] for r in batch]
        ranked=queue(weights,prop,day,leads)
        earliest=sorted(range(len(batch)),key=lambda i:-leads[i])
        recent=sorted(range(len(batch)),key=lambda i:leads[i])
        n=len(batch); stale=sum(y>0 for _,y in batch)
        for pct in range(5,55,5):
            k=n*pct//100
            def hits(order):return sum(batch[i][1]>0 for i in order[:k])
            row=dict(days=1,eligible=n,checked=k,stale=stale,random=k*stale/n,
                     longest=hits(earliest),shortest=hits(recent),model=hits(ranked),
                     cancels=sum(batch[i][1]==1 for i in ranked[:k]),noShows=sum(batch[i][1]==2 for i in ranked[:k]))
            by_prop[prop][pct].update(row)
            if pct==20:by_date[day.isoformat()].update(row)
    curves={k:dict(v) for k,v in by_prop.items()}
    curves['Overall']={p:sum((by_prop[k][p] for k in by_prop),Counter()) for p in range(5,55,5)}
    primary=curves['Overall'][20]
    passed=primary['model']>max(primary['longest'],primary['shortest'],primary['random']) and all(
          stats[20]['model']>=stats[20]['random'] for stats in by_prop.values())
    return dict(passed=passed,curves=curves,days=dict(by_date))

def study(file):
    if hashlib.sha256(file.read_bytes()).hexdigest()!=SOURCE_SHA: raise ValueError('Unexpected historical dataset')
    train=[];held=[];excluded=Counter()
    with file.open(encoding='utf-8') as f:
        for row in csv.DictReader(f):
            parsed=extract(row)
            if isinstance(parsed,str):excluded[parsed]+=1;continue
            d=parsed[1]
            if d.year==2017: held.append(parsed)
            elif date(2015,1,1)<=d<date(2016,12,29): train.append(parsed)
            else: excluded['splitBuffer']+=1
    if not held or not train:raise ValueError('Missing period')
    weights=fit(train)
    return dict(source=URL,sha256=SOURCE_SHA,read=len(train)+len(held)+sum(excluded.values()),
                training=len(train),excluded=dict(excluded),first=str(min(x[1] for x in held)),last=str(max(x[1] for x in held)),
                weights={','.join(map(str,k)):v for k,v in weights.items()},**test(weights,held))
if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('source',type=Path)
    p.add_argument('output',type=Path)
    a=p.parse_args()
    result=study(a.source)
    a.output.write_text(json.dumps(result,indent=2)+'\n')
    for k,curves in result['curves'].items():print(k,dict(curves[20]))
    print(result['excluded'],result['read'],result['training'],result['passed'])
