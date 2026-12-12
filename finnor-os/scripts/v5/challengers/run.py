#!/usr/bin/env python3
"""Frozen challenge. Run from any directory. Only a disposable isolated local environment."""
import argparse, base64, contextlib, datetime as dt, hashlib, importlib.metadata as md, itertools, json, os, platform, re, shutil, sqlite3, subprocess, sys, tempfile, time, warnings, zipfile
from pathlib import Path
from fractions import Fraction
from xml.etree import ElementTree as ET
HERE=Path(__file__).resolve().parent; spec=json.loads((HERE/'cases.json').read_text()); COMMIT=spec['commit']
def sha(v):return hashlib.sha256(v).hexdigest()
def read(p):return json.loads(Path(p).read_text())
def dump(p,obj):Path(p).write_text(json.dumps(obj,indent=2,ensure_ascii=False)+'\n')
def blobs(p):
 with zipfile.ZipFile(p) as z:return {i:sha(z.read(i)) for i in z.namelist() if not i.endswith('/')}
def managed():
 # Use the user's isolated approved versions; never fall back to cloud endpoints.
 for p in [HERE/'.tools'/'sdks',HERE/'.tools'/'pyscipopt']:sys.path.insert(0,str(p))
 os.environ['LANGSMITH_TRACING']='false';os.environ['LANGCHAIN_TRACING_V2']='false'
def freeze(repo,trace_dir,out):
 assert subprocess.check_output(['git','-C',str(repo),'rev-parse','HEAD'],text=True).strip()==COMMIT
 assert not subprocess.check_output(['git','-C',str(repo),'diff','--name-only','HEAD','--','finnor-os/packages','finnor-os/tests/artifact-corpus'])
 if trace_dir:
  result=[]
  for mode in spec['traceProfiles']:
   d=trace_dir/('semantic-'+mode+'-33e3');f=d/('v5-'+mode+'.json');v=read(f); verdict=read(d/'verdict.json')
   assert verdict['status']=='PASS' and v['sourceCut']['revision']==COMMIT and v['sourceCut']['workingPatchSha256']==sha(b'')
   intent=v['review']['preparedAction'];check=v['capacity']['check']; receipt=v['receipt']
   assert v['receipt']['effectHash']==intent['effectHash'] and receipt['workId']==v['workId'] and receipt['effectId']==intent['effectId']
   result.append({'id':mode,'inputReceiptSha256':sha(f.read_bytes()),'verdictSha256':sha((d/'verdict.json').read_bytes()),'work':v['workId'],'effect':receipt['effectId'],'other':check['competitorWorkId'],'source':v['source']['sha256'],'prior':v['prior']['sha256'],'digest':receipt['effectHash'],'gross':intent['grossMinor'],'intent':intent,'finnorReceipt':receipt['postedCreditMinor'],'submissions':len(v['settlement']['providerAttempts']),'scopeDenials':check['selectiveS5ReplayDenials'],'capacityCheck':{k:check[k] for k in ('method','witnesses','competitiveDemandRefused','unrelatedWorkUnchanged','reservationsCreated','unrelatedReservationsUnchanged')},'verified':v['settlement']['final']['effect_status']=='verified','financeScope':v['posting']['qualification']})
 else:
  result=read(HERE/'evidence'/'cases-traces.json')
 assert [t['id'] for t in result]==spec['traceProfiles']
 dump(out/'cases-traces.json',result)
 control={k:sha((repo/'finnor-os'/k).read_bytes()) for k in ['packages/ooxml/src/index.ts','packages/spreadsheet-ir/src/index.ts','packages/underwriting/src/returns.ts','packages/governed-execution/src/protocol.ts','scripts/v5/reviewed-rebate-capacity.ts']+['tests/artifact-corpus/'+a[0] for a in spec['office']]}
 hashes={n:sha((HERE/n).read_bytes()) for n in ('cases.json','registry.json','candidate.mts','run.py','durability.py')}
 dump(out/'freeze.json',{'schema':'finnor.stage4.freeze.v1','candidateCommit':COMMIT,'traces':[(t['id'],t['inputReceiptSha256']) for t in result],'workloadSha256':sha((out/'cases-traces.json').read_bytes()+(HERE/'cases.json').read_bytes()),'sourceSha256':control,'runnerSha256':hashes,'elapsedInputs':'cold/warm semantics and external waiting are not matched across client processes; raw local elapsed measurements are diagnostic only.','kernel':platform.system()+' '+platform.machine(),'packages':{k:md.version(k) for k in ('cryptography','openpyxl','scipy','numpy','temporalio','langgraph','langgraph-checkpoint-sqlite','pyscipopt')}})
 return result

def office(repo,out,cand):
 import openpyxl
 from posixpath import normpath, join
 def part(file,sheet):
  with zipfile.ZipFile(file) as z:
   ns={'m':'http://schemas.openxmlformats.org/spreadsheetml/2006/main','r':'http://schemas.openxmlformats.org/officeDocument/2006/relationships'}
   wb=ET.fromstring(z.read('xl/workbook.xml'));rels=ET.fromstring(z.read('xl/_rels/workbook.xml.rels'))
   s=next(e for e in wb.findall('.//m:sheet',ns) if e.get('name')==sheet);rid=s.get('{'+ns['r']+'}id'); target=next(x.get('Target') for x in rels if x.get('Id')==rid);return normpath(target.lstrip('/') if target.startswith('/') else join('xl',target))
 def sems(file):
  wb=openpyxl.load_workbook(file,data_only=False);
  try:return {(s.title,c.coordinate):str(c.value) for s in wb for c in s._cells.values() if c.value is not None}
  finally:wb.close()
 rows=[]
 for file,sheet,addr,val in spec['office']:
  f=repo/'finnor-os/tests/artifact-corpus'/file; inp=blobs(f);before=sems(f)
  p=out/('openpyxl-'+file);s=time.perf_counter()
  with warnings.catch_warnings(record=True) as ws:
   b=openpyxl.load_workbook(f);b[sheet][addr]=val;b.save(p);b.close()
  elapsed=(time.perf_counter()-s)*1000
  row={'file':file,'partCount':len(inp),'changedTarget':sheet+'!'+addr,'inputSha256':sha(f.read_bytes()),'openpyxlElapsedMs':elapsed,'openpyxlWarningCount':len(ws)}
  elig={part(f,sheet),'xl/workbook.xml'} # workbook calculation-dirty metadata may also be touched.
  for name,product in [('finnor',out/('finnor-'+file)),('openpyxl',p)]:
   if not product.exists():
    row[name]={'error':next((a.get('error') for a in cand['office'] if a['file']==file),'missing output')};continue
   after=sems(product);a=blobs(product);changed=sorted(k for k in set(inp)|set(a) if a.get(k)!=inp.get(k));unexpected=sorted(set(changed)-elig);expected=dict(before);expected[sheet,addr]=str(val)
   row[name]={'targetValueAsRead':after.get((sheet,addr)), 'allOtherCellValuesAndFormulaTextsEqual':{k:v for k,v in before.items() if k!=(sheet,addr)}=={k:v for k,v in after.items() if k!=(sheet,addr)},'expectedEdit':after==expected,'changedParts':changed,'outsideDeclared':unexpected,'preservedAllOtherParts':not unexpected,'sha256':sha(product.read_bytes())}
  rows.append(row)
 return rows

def financial(out,cand):
 from scipy.optimize import brentq
 from openpyxl import Workbook,load_workbook
 book=Workbook();book.remove(book.active);cases=spec['returns']
 for name,dates,amts in cases:
  sh=book.create_sheet(name)
  for i,(day,n) in enumerate(zip(dates,amts),1):sh.cell(i,1,dt.date.fromisoformat(day));sh.cell(i,2,n)
  sh['D1']='=IRR(B1:B%d)'%len(amts);sh['E1']='=XIRR(B1:B%d,A1:A%d)'%(len(amts),len(amts))
 ip=out/'finance-controls.xlsx';book.save(ip); local=out/'calc';local.mkdir()
 soff=shutil.which('soffice')
 elapsed=time.perf_counter();subprocess.run([soff,'-env:UserInstallation='+(out/'lo-profile').as_uri(),'--headless','--convert-to','xlsx','--outdir',str(local),str(ip)],timeout=55,check=True,capture_output=True)
 elapsed=(time.perf_counter()-elapsed)*1000;w=load_workbook(local/ip.name,data_only=True,read_only=True)
 rows=[]
 for (name,dates,amts),native in zip(cases,cand['returns']):
  row={'id':name};rng=dates
  for k,col in [('irr','D1'),('xirr','E1')]:
   periods=range(len(amts)) if k=='irr' else [(dt.date.fromisoformat(day)-dt.date.fromisoformat(rng[0])).days/365 for day in rng]
   ref=None
   if name=='ambiguous': expected='IRR_AMBIGUOUS'
   elif name=='undefined':expected='IRR_UNDEFINED'
   else:
    expected='UNIQUE';ref=brentq(lambda r:sum(a/(1+r)**d for a,d in zip(amts,periods)),-.95,50,xtol=1e-13)
   calc=w[name][col].value;fn=native[k];correct=(fn.get('error')==expected if expected!='UNIQUE' else abs(float(fn['rate'])-ref)<spec['rateAbsoluteTolerance'])
   row[k]={'expected':expected,'independentRoot':ref,'finnor':fn,'calc':calc,'finnorMatchesOracle':correct,'calcMatchesScalarWhenUnique':None if ref is None else isinstance(calc,(float,int)) and abs(calc-ref)<spec['rateAbsoluteTolerance']}
  rows.append(row)
 w.close();return {'coldCalcLaunchWorkbookSaveMs':elapsed,'calcVersion':subprocess.check_output([soff,'--version'],text=True).strip(),'rows':rows,'note':'The ambiguous polynomial has roots 10% and 20% (both periodic and exactly 365-day gaps); choosing a root is not evidence of unique underwriting authority. Unmatched handling remains visible.'}

def signed(out,can):
 from cryptography.hazmat.primitives import serialization
 from cryptography.exceptions import InvalidSignature
 key=serialization.load_pem_private_key((out/'fixture-key.pem').read_bytes(),None);pub=key.public_key();rows=[]
 for q in can['proof']:
  start=time.perf_counter();p=base64.b64decode(q['canonical']);sig=base64.b64decode(q['signature']);pub.verify(sig,p);a=bytearray(p);a[len(a)//2]^=1
  try:pub.verify(sig,bytes(a));denied=False
  except InvalidSignature:denied=True
  rows.append({'id':q['id'],'bytes':len(p),'sha256':sha(p),'hashMatch':sha(p)==q['sha256'],'nativeVerified':q['selfVerified'],'nativeRejectedChanged':q['changedRejected'],'independentEd25519Verified':True,'independentTamperRejected':denied,'matchedExactByteSignature':key.sign(p)==sig,'elapsedMs':(time.perf_counter()-start)*1000})
 return rows

def alloc(traces):
 from pyscipopt import Model
 rows=[]
 for t in traces:
  rc=t['capacityCheck']; limits=[Fraction(w['maximum']) for w in rc['witnesses']];assert len(limits)==2
  # Existing signed owner specifically refuses the competing obligation AFTER one slot was assigned.
  # Do not pretend that the FINNOR route picked an objective-maximising bidder.
  x=Model();x.hideOutput();v=x.addVar('new_competing_slot',vtype='B');s=time.perf_counter()
  for w,mx in zip(rc['witnesses'],limits):x.addCons(v+int(Fraction(w['used'])) <= int(mx))
  x.setObjective(v,'maximize');x.optimize();status=x.getStatus();best=x.getVal(v)
  legal=[k for k in (0,1) if all(Fraction(k)+Fraction(w['used'])<=lim for w,lim in zip(rc['witnesses'],limits))]
  rows.append({'id':t['id'],'solver':'SCIP %s.%s.%s'%(x.getMajorVersion(),x.getMinorVersion(),x.getTechVersion()),'status':str(status),'optimum':best,'fractionEnumeration':legal,'numericalProposalExactAgreement':best==max(legal),'finnorCompetitorRefused':rc['competitiveDemandRefused'],'unrelatedHoldStillPresent':rc['unrelatedReservationsUnchanged'],'elapsedMs':(time.perf_counter()-s)*1000})
 return rows

def main():
 ap=argparse.ArgumentParser();ap.add_argument('--repo',required=True,type=Path);ap.add_argument('--trace-dir',type=Path);ap.add_argument('--out',required=True,type=Path);ap.add_argument('--node',type=Path);ap.add_argument('--components-only',action='store_true');args=ap.parse_args()
 managed();out=args.out.resolve();out.mkdir(parents=True,exist_ok=False);repo=args.repo.resolve();tr=freeze(repo,args.trace_dir,out)
 from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
 from cryptography.hazmat.primitives import serialization
 k=Ed25519PrivateKey.generate();private=out/'fixture-key.pem';private.write_bytes(k.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()));private.chmod(0o600)
 (out/'fixture-public.pem').write_bytes(k.public_key().public_bytes(serialization.Encoding.PEM,serialization.PublicFormat.SubjectPublicKeyInfo))
 try:
  node=str(args.node.resolve()) if args.node else 'node';subprocess.run([node,'--import',str(repo/'finnor-os/node_modules/tsx/dist/loader.mjs'),str(HERE/'candidate.mts'),str(repo),str(HERE),str(out)],check=True,timeout=80,cwd=repo/'finnor-os',env=dict(os.environ,TSX_DISABLE_CACHE='1'))
  c=read(out/'candidate.json');data={'office':office(repo,out,c),'financial':financial(out,c),'signature':signed(out,c),'allocation':alloc(tr)};dump(out/'components.json',data)
 finally:private.unlink(missing_ok=True)
 print('Office, returns, signature and resource components complete',flush=True)
 if not args.components_only:
  from durability import run
  raw=run(out,HERE/'.tools',tr);dump(out/'durability.json',raw)
 print('complete',flush=True)
if __name__=='__main__':main()
