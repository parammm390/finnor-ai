"""Evaluate the equipment and availability offer on the new-buyer subset."""
from markets import Path, json, re
import sys

def check(folder, scored):
    sample=next(row['later'] for row in scored['top'] if row['phrase']=='grounds maintenance')
    results=[]
    for r in sample:
        rows=json.loads((folder/(r['day']+'.json')).read_text())['records']
        match,=[s for s in rows if s['ocid']==r['ocid'] and s['id']==r['id']]
        text=match['title']+' '+match['body']
        assets=re.findall(r'\b(?:equipment|machinery|plant|mower|vehicle|tractor|fleet)s?\b',text,re.I)
        terms=re.findall(r'\b(?:loaner|loan equipment|replacement equipment|downtime|uptime|standby|availability guarantee)s?\b',text,re.I)
        results.append(dict(id=r['id'],assets=assets,terms=terms))
    return dict(count=len(results),related=sum(bool(r['assets']) for r in results),
                specific=sum(bool(r['assets'] and r['terms']) for r in results),rows=results)
if __name__=='__main__':
    print(json.dumps(check(Path(sys.argv[1]),json.loads(Path(sys.argv[2]).read_text())),indent=2))
