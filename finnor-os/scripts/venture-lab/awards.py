"""A future, external comparison set. Do not open before freezing the search."""
import argparse, datetime as dt, hashlib, json, pathlib, re, time

import requests
from urllib.parse import urlencode

API = "https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages"
LICENCE = "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/"
def parse(r, day):
    key=r.get('id','')
    if r.get("date","")[:10]!=day or 'award' not in r['tag'] or not re.fullmatch(r'\d{6}-\d{4}',key):
        return
    active=[a for a in r.get('awards',[]) if a.get('status')=='active' and a.get('suppliers')]
    if not active:
        return
    t=r.get('tender',{})
    title=' '.join((t.get('title') or '').split())[:220]
    text=' '.join((t.get('description') or '').split())[:900]
    buyer=r.get('buyer',{}).get('name')
    if not title or not buyer or not text:
        return
    return dict(id=key,day=day,title=title,body=text,buyer=buyer,ocid=r['ocid'],
                url=f'https://www.find-tender.service.gov.uk/Notice/{key}',count=len(active))

def main():
    p=argparse.ArgumentParser()
    p.add_argument('directory',type=pathlib.Path)
    p.add_argument('--year',type=int,default=2025)
    args=p.parse_args()
    args.directory.mkdir(exist_ok=True,parents=True)
    dates=[dt.date(args.year,1,1)+dt.timedelta(days=i) for i in range(366)]
    dates=[d for d in dates if d.weekday()==1 and d.year==args.year]
    def day(d):
        stamp=d.isoformat()
        params=dict(updatedFrom=stamp+'T00:00:00',updatedTo=(d+dt.timedelta(days=1)).isoformat()+'T00:00:00',stages='award',limit=100)
        # One bounded sample per day. Do not chase cursors or ingest contacts.
        url=API+'?'+urlencode(params,safe=':')
        out=args.directory/(stamp+'.json')
        if out.exists():return json.loads(out.read_text())
        time.sleep(3)
        for attempt in range(3):
            try:
                r=requests.get(url,timeout=(6,30),allow_redirects=False)
                if r.status_code == 429:
                    return dict(day=stamp,url=url,records=[],error="429",retry=r.headers.get('Retry-After'))
                if r.status_code!=200: raise ValueError(str(r.status_code))
                page=r.json()
                data=dict(day=stamp,url=url,sha256=hashlib.sha256(r.content).hexdigest(),truncated=bool(page.get('links',{}).get('next')),
                          records=[a for item in page['releases'] if (a:=parse(item,stamp))])
                out.write_text(json.dumps(data)+'\n')
                time.sleep(1.1)
                return data
            except (ValueError,KeyError,requests.RequestException) as e:
                if attempt==2:return dict(day=stamp,url=url,records=[],error=str(e))
                time.sleep(2+attempt)
    rows=[]
    for d in dates:
        if rows and rows[-1].get('error') in ('429','rate limited'):
            rows.append(dict(day=d.isoformat(),records=[],error='rate limited'))
        else:rows.append(day(d))
    index=[dict({k:v for k,v in r.items() if k!='records'},size=len(r['records'])) for r in rows]
    (args.directory/'index.json').write_text(json.dumps(index,indent=2)+'\n')
    print(len(index),'days,',sum('error' in x for x in index),'gaps,',sum(x['size'] for x in index),'active award notices')
if __name__=='__main__':main()
