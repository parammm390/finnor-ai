"""Discover recurring purchases from titles without a sector vocabulary."""
from collections import defaultdict
import argparse, hashlib, json, random, re, unicodedata
from pathlib import Path

# Only procurement boilerplate, dates, entities and common linking words.
STOP=set("""of to the and for from in by on a an at with under into or across non new via its
out lot lots framework agreement contract contracts call off direct award supply supplying
provision providing purchase services service works scheme project tender tenders procurement
annual year years months number reference ref notice extension delivery requirements replacement
support system systems england scotland wales northern ireland united kingdom council borough
authority county district city london ltd limited plc trust university group nhs national uk
management managed provider suppliers public consortium department part ii iii phase various
including design install installation""".split())
def norm(text):
    return re.findall("[a-z0-9]+",unicodedata.normalize('NFKD',text.casefold()))
def buyer(row):
    return ' '.join(w for w in norm(row['buyer']) if w not in {'the','limited','ltd','plc','and'})
def terms(text):
    words=[w for w in norm(text) if len(w)>2 and w.isalpha() and w not in STOP]
    # Unbroken order of the remaining content words. No synonym expansion.
    return set(zip(words,words[1:]))
def digest(data):return hashlib.sha256(data).hexdigest()
def encode(x):return (json.dumps(x,indent=2,ensure_ascii=False,sort_keys=True)+'\n').encode()
def load(folder,early,skip=()):
    pages=json.loads((folder/'index.json').read_text())
    ids=set(skip)
    rows=[]
    for entry in sorted(pages,key=lambda e:e['day']):
        if not entry['day'].startswith('2025-') or entry.get('error'):raise ValueError("Need complete 2025 sample")
        if (entry['day']<'2025-07-01')!=early:continue
        page=json.loads((folder/(entry['day']+'.json')).read_text())
        if page['sha256']!=entry['sha256'] or len(page['records'])!=entry['size']:raise ValueError('Page mismatch')
        for r in page['records']:
            if r['day']!=entry['day'] or not buyer(r):raise ValueError('Invalid award')
            if r['ocid'] in ids:continue
            ids.add(r['ocid'])
            rows.append({k:r[k] for k in ['title','day','ocid','buyer','url','id']})
    return rows
def mine(rows):
    if any(r['day']>='2025-07-01' for r in rows):raise ValueError("Later award in training")
    occurrences=defaultdict(list)
    for r in rows:
        for phrase in terms(r['title']):occurrences[phrase].append(r)
    options=[]
    for key,items in sorted(occurrences.items()):
        n=len(set(map(buyer,items)))
        if n<2 or len({r['day'][:7] for r in items})<2:continue
        options.append(dict(phrase=' '.join(key),buyers=n,months=len({r['day'][:7] for r in items}),items=items))
    # Never let the same procurement select two categories in the trial.
    used=set()
    def select(population):
        picked=[]
        for c in population:
            ids={r['ocid'] for r in c['items']}
            if ids & used:continue
            used.update(ids)
            picked.append(c)
            if len(picked)==10:break
        return picked
    top=select(sorted(options,key=lambda c:(-c['buyers'],-c['months'],c['phrase'])))
    random.Random(47).shuffle(options)
    control=select(options)
    return dict(early=digest(encode(rows)),train=len(rows),eligible=len(options),top=top,control=control)
def score(trial,early,later):
    if trial!=mine(early) or any(r['day']<'2025-07-01' for r in later):raise ValueError("Split or frozen shortlist changed")
    if {r['ocid'] for r in early}&{r['ocid'] for r in later}:raise ValueError('Overlapping procurements')
    def check(entry):
        topic=tuple(entry['phrase'].split())
        known=set(map(buyer,entry['items']))
        hits=[r for r in later if topic in terms(r['title']) and buyer(r) not in known]
        n=len(set(map(buyer,hits)))
        return dict(**entry,later=hits,additional=n,repeated=n>=2)
    result={k:[check(c) for c in trial[k]] for k in ['top','control']}
    t,c=[sum(item['repeated'] for item in result[k]) for k in ('top','control')]
    passed=len(result['top'])==len(result['control'])==10 and t>=5 and t>c
    return dict(train=len(early),evaluation=len(later),future=digest(encode(later)),topHits=t,controlHits=c,passed=passed,**result)
if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('folder',type=Path)
    p.add_argument('trial',type=Path)
    p.add_argument('--score',type=Path)
    a=p.parse_args()
    rows=load(a.folder,True)
    if not a.score:
        data=mine(rows)
        with a.trial.open('xb') as f:f.write(encode(data))
        print(digest(encode(data)),data['train'],data['eligible'],[c['phrase'] for c in data['top']])
    else:
        result=score(json.loads(a.trial.read_text()),rows,load(a.folder,False,[r['ocid'] for r in rows]))
        with a.score.open('xb') as f:f.write(encode(result))
        print(result['topHits'],result['controlHits'],result['passed'])
        for row in result['top']:print(row['phrase'],row['buyers'],row['additional'])
