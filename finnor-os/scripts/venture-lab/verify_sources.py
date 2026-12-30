"""Independently rerun the calculations from an existing local source cache."""
from pathlib import Path
from hashlib import sha256
import argparse, json
import audit, capital, discover, ground, hotel, markets, purchases, redesign, standby
from corpus import read, sha

def verify(root):
    studies=Path(__file__).with_name('studies')
    def compare(value,file):
        # Normalize integer keys in a Python calculation to their JSON representation.
        serialized=json.dumps(value,default=float,allow_nan=False)
        if json.loads(serialized)!=read(root/file):
            raise ValueError('Recalculation differs for '+file)
        print('Matched',file,flush=True)
    for folder in ('edgar','second'):
        for m in read(root/folder/'manifest.json'):
            if 'file' in m and sha((root/folder/m['file']).read_bytes())!=m['sha256']:
                raise ValueError('Different SEC filing '+m['file'])
    reports,ideas=audit.lock(studies,root/'frozen.json')
    for partition,report in [('base',reports),('heldout',read(root/'new.json'))]:
        path=root/partition
        if report['implementation']!=sha(Path(discover.__file__).read_bytes()):
            raise ValueError('Discovery implementation changed')
        if report['hashes']!={f:sha((path/f).read_bytes()) for f in ('vectors.npy','records.json')}:
            raise ValueError('Different corpus')
        rows,x=discover.inputs(path)
        if any(r['date']>report['cutoff'] for r in rows) or discover.mine(rows,x)!=report['candidates']:
            raise ValueError('Discovery changed')
        print('Matched',partition,len(rows),'passages',flush=True)
    compare(dict(filings=audit.future_test(reports,root/'base',root/'future'),
                 purchases=audit.purchases(ideas,root/'awards',reports['cutoff'])),'audit.json')
    trial=read(root/'market-lock.json')
    samples=purchases.sample(root/'awards')
    compare(samples,'purchases.json')
    result=markets.score(trial,samples['early'],samples['later'])
    compare(result,'markets.json')
    compare(ground.check(root/'awards',result),'ground.json')
    compare(hotel.study(root/'hotels.csv'),'hotel.json')
    rates=capital.table(root/'energy')
    sources={key:dict(url=url,sha256=sha256((root/'energy'/(key+'.xlsx')).read_bytes()).hexdigest())
             for key,url in capital.FILES.items()}
    compare(dict(sources=sources,metros=capital.METROS,inputs=rates,results=[capital.compare_years(rates,n)
            for n in (75,100)]),'capital.json')
    for suffix,column in [('', 'papertonscollected'),('-mgp','mgptonscollected')]:
        compare(standby.study(root/'tonnage.csv',column),'standby'+suffix+'.json')
        compare(redesign.evaluate(root/'tonnage.csv',column),'redesign'+suffix+'.json')

if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('folder',type=Path)
    verify(p.parse_args().folder)
