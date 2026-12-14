#!/usr/bin/env python3
"""Independent extra mechanisms. Does not grant promotion or expose local services."""
import argparse, fractions, hashlib, json, re, subprocess, os, sys
from pathlib import Path
HERE=Path(__file__).resolve().parent
def j(p):return json.loads(p.read_text())
def dump(p,x):p.write_text(json.dumps(x,indent=2)+'\n')
sha=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
def main():
 ap=argparse.ArgumentParser();ap.add_argument('--out',required=True,type=Path);ap.add_argument('--trace-dir',type=Path);ap.add_argument('--node',default='node');args=ap.parse_args()
 out=args.out.resolve();tr=j(out/'cases-traces.json');src=HERE/'evidence'/'dataflow-cases.json'
 if args.trace_dir:
  inputs=[]
  for v in tr:
   i=v['id'];p=args.trace_dir/f'semantic-{i}-33e3'/f'v5-{i}.json';assert sha(p)==v['inputReceiptSha256'];d=j(p);r=d['review'];doc=d['source']['documentId']
   obs=lambda k:next(x for x in r[k]['manifest']['versions']['ic']['evidence']['documents'] if x['documentId']==doc)
   inputs.append({'id':i,'work':d['workId'],'source':d['source'],'prior':d['prior'],'unrelated':r['burst'],'firstSignedDocument':obs('first'),'afterSignedDocument':obs('after')})
 else:inputs=j(src)
 dump(out/'dataflow-cases.json',inputs)
 dump(out/'extra-freeze.json',{'scope':'predeclared component fixtures only','input':sha(out/'dataflow-cases.json'),'programs':{p:sha(HERE/p) for p in ['extra.py','dataflow.mjs']},'scipDebSha256':'cf5dd0b675e268fa3a2e802a36df0df7079fdfdc4606a44ffde136899570c56a','d2tsIntegrity':'sha512-2cyiDSaq5VxEHOQZ0yvknkdrVA44VADdDhNdeM3MIAVeati7gkiixKnX5osFaKvxM6SeLRKLQcaHSvlvdMDFRQ==','cases':'Each committed reviewed reservation competes with the next request, plus one independent positive availability sanity control (NOT FINNOR-matched); separately run causally relevant document replacement and all genuine material and unrelated version IDs from the signed fixture output.'})
 scip=HERE/'.tools/scip10/usr/bin/scip'; rows=[]
 for t in tr:
  for positive in (False,True):
   suffix='positive-sanity' if positive else 'post-hold';f=out/('scip-'+t['id']+'-'+suffix+'.lp')
   maxs=[fractions.Fraction(w['maximum']) for w in t['capacityCheck']['witnesses']]
   used=[fractions.Fraction(w['used']) for w in t['capacityCheck']['witnesses']] if not positive else [fractions.Fraction(0) for _ in maxs]
   remain=[int(m-u) for m,u in zip(maxs,used)];assert all((m-u).denominator==1 and m-u==r for m,u,r in zip(maxs,used,remain))
   f.write_text('Maximize\n new_slot\nSubject To\n'+''.join(' bound%d: new_slot <= %d\n'%(i,q) for i,q in enumerate(remain))+'Binary\n new_slot\nEnd\n')
   cmd=[str(scip),'-c','set exact enable TRUE','-c','read '+str(f),'-c','optimize','-c','display solution','-c','quit']
   run=subprocess.run(cmd,capture_output=True,text=True,timeout=15);log=run.stdout+run.stderr;lf=f.with_suffix('.log');lf.write_text(log)
   match=re.search(r'objective value:\s*([-+\d.eE]+)',log,re.I);assert match,log[-1400:];value=fractions.Fraction(match[1]);expected=max(k for k in (0,1) if all(k+u<=m for u,m in zip(used,maxs)))
   assert run.returncode==0 and 'exact/enable = TRUE' in log and '[optimal solution found]' in log and value==expected and 'ERROR' not in log
   rows.append({'id':t['id'],'scenario':suffix,'mode':'SCIP 10.1.0 numerically exact','solution':str(value),'independentFeasibleSets':[k for k in (0,1) if all(k+u<=m for u,m in zip(used,maxs))],'originalFINNORComparison':None if positive else t['capacityCheck']['competitiveDemandRefused'] and value==0,'logSha256':sha(lf)})
 dump(out/'exact-scip.json',rows);subprocess.run([args.node,str(HERE/'dataflow.mjs'),str(out)],check=True,timeout=20)
if __name__=='__main__':main()
