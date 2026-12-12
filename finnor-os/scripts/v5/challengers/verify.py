#!/usr/bin/env python3
"""Offline audit of the recorded qualified component facts. No network, promotion, inference or field claims."""
import argparse,base64,hashlib,json,math,re
from pathlib import Path
from fractions import Fraction
from functools import lru_cache
H=Path(__file__).resolve().parent; j=lambda p:json.loads(p.read_text())
sha=lambda b:hashlib.sha256(b).hexdigest()
PROFILE=['ordinary','adverse','adverse-100']
def need(b,msg):
 if not b:raise ValueError(msg)
def ids(rows,expected):need([r['id'] for r in rows]==expected,'missing/reordered case')
REVISION='33e38f683d3d60b683d6da07ded8bcad1f4631f3'
# Independent original fixture + verdict bytes, not self-declared packet hashes.
# Original archive SHA-256: 240f996933782d7ffbd0bfc8054da10a9f0b509e5b77c4eed18f0347986a9d4b.
ORIGINALS={
 'ordinary':('3cac9d218d89a74b87e3551e415afd1320c12bbf7fd906c99fd7fdc85b36e44a',
             'aeb218cb2242db02fda6ff3a64e78d0f18575b6ed6555d7139f66473f19293f8'),
 'adverse':('fb92b77308a83325fbc0914ea60c3b716d9bbb6127b954c07b0c4e4521b6dece',
            '0dd50d8228f77b0c5741d738c38fee68a601fa95a261e6b0b056b7d62b3659a2'),
 'adverse-100':('498b438f9a1a978c45cb4e343029415769a56e5a2db22eaa59b24a8d6c6093c2',
                '3edcc955a8407e8511257b2d6128fe70bf56b32ced12aba308da60d722db37f4'),
}
def check_signature(pem,signature,payload):
 from cryptography.exceptions import InvalidSignature
 from cryptography.hazmat.primitives import serialization
 from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
 key=serialization.load_pem_public_key(pem)
 need(isinstance(key,Ed25519PublicKey),'not an Ed25519 fixture key')
 key.verify(signature,payload)
 try:key.verify(signature,payload+b' ')
 except InvalidSignature:return
 raise ValueError('tamper verification')

# Only immutable Ed25519 arithmetic is reusable, never file identity, authority,
# observed outcomes or campaign admission. Large inputs bypass the process cache.
verified_signature=lru_cache(maxsize=24)(check_signature)
def check_solver_files(directory, rows, traces):
 # Compute from the frozen resource witnesses, not the JSON verdict or LP.
 expected_roster=[(mode,scenario) for mode in PROFILE for scenario in ('post-hold','positive-sanity')]
 need([(r['id'],r['scenario']) for r in rows]==expected_roster,'solver roster')
 for row in rows:
  mode,scenario=row['id'],row['scenario']
  witnesses=next(t for t in traces if t['id']==mode)['capacityCheck']['witnesses']
  limits=[Fraction(w['maximum'])-(Fraction(w['used']) if scenario=='post-hold' else 0) for w in witnesses]
  need(len(limits)==2 and all(v.denominator==1 for v in limits),'registered slot capacity')
  legal=[k for k in (0,1) if all(k<=v for v in limits)]
  need(legal==row['independentFeasibleSets'] and Fraction(row['solution'])==max(legal),'solver feasible set')
  stem='scip-'+mode+'-'+scenario
  lp=(directory/(stem+'.lp')).read_text().split()
  tokens=['Maximize','new_slot','Subject','To']
  for i,limit in enumerate(limits): tokens.extend([f'bound{i}:','new_slot','<=',str(limit)])
  need(lp==tokens+['Binary','new_slot','End'],'registered LP does not match original slot')
  raw=(directory/(stem+'.log')).read_bytes()
  need(sha(raw)==row['logSha256'],'solver log digest')
  log=raw.decode()
  opened=re.findall(r'^read problem <([^>]+)>$',log,re.M)
  need(len(opened)==1 and Path(opened[0]).name==stem+'.lp','solver ran a different registered case')
  need('exact/enable = TRUE' in log and '[optimal solution found]' in log and 'ERROR' not in log,
       'solver did not complete exact optimal solve')
  for name in ['Exact Primal Bound','Exact Dual Bound','objective value']:
   reported=re.findall('^'+name+r'[ \t]*:[ \t]*(\S+)[ \t]*$',log,re.M)
   need(len(reported)==1 and Fraction(reported[0])==max(legal),'solver raw '+name)

def check_dataflow(directory,runner,incremental,traces):
 frozen=j(directory/'extra-freeze.json'); inputs=(directory/'dataflow-cases.json').read_bytes()
 need(sha(inputs)==frozen['input'],'incremental input digest')
 need(frozen['programs']=={n:sha((runner/n).read_bytes()) for n in ('extra.py','dataflow.mjs')},'incremental registered programs')
 cases=json.loads(inputs); ids(cases,PROFILE)
 for original,row,trace in zip(cases,incremental,traces,strict=True):
  current,prior,unrelated=original['source'],original['prior'],original['unrelated']
  source_id,version,hash_=current['documentId'],current['versionId'],current['sha256']
  need((original['work'],source_id,version,hash_,prior['sha256'])==
       (trace['work'],trace['intent']['documentId'],trace['intent']['sourceVersionId'],trace['source'],trace['prior']),
       'incremental original source')
  need(prior['documentId']==source_id and prior['versionId']!=version and unrelated['documentId']!=source_id,
       'incremental source separation')
  for k in ('firstSignedDocument','afterSignedDocument'):
   cut=original[k]
   need((cut['documentId'],cut['pinnedVersionId'],cut['currentVersionId'],cut['pinnedContentHash'],cut['currentContentHash'])==
        (source_id,version,version,hash_,hash_),'incremental signed readback')
  versions=unrelated['versions']; count=100 if row['id']=='adverse-100' else 1
  need(len(versions)==len(set(versions))==count and not {prior['versionId'],version}.intersection(versions),'incremental distinct source versions')
  expected=[('historical cut',1,1),('material revision',1,2)]+[(f'unrelated-{i+1}',1,0) for i in range(count)]+[
   ('extra permission negative control',0,1),('extra permission restore',1,1)]
  need([(h['label'],h['entries'],h['visibleDeltas'],h['watermark']) for h in row['history']]==
       [(*values,i+1) for i,values in enumerate(expected)],'incremental readback sequence')
 return cases

def check_joined(archive,traces,dataflow):
 import zipfile
 with zipfile.ZipFile(archive) as z:
  names=z.namelist()
  def read(name):
   need(names.count(name)==1 and z.getinfo(name).file_size<=2_000_000,'missing, duplicate or oversized original: '+name)
   return z.read(name)
  for trace,source in zip(traces,dataflow,strict=True):
   mode=trace['id']; name=f'v5-{mode}.json'; prefix=f'verified/{mode}/'
   raw,verdict=read(prefix+name),read(prefix+'verdict.json')
   need((sha(raw),sha(verdict))==ORIGINALS[mode]==(trace['inputReceiptSha256'],trace['verdictSha256']),'original signed fixture digest')
   d,v=json.loads(raw),json.loads(verdict)
   receipt=d['receipt']; check=d['capacity']['check']; first=[r for r in v['receipts'] if r['name']==name]
   need((v['status'],v['mode'],v['revision'],v['qualification'])==('PASS',mode,REVISION,'LOCAL_DISPOSABLE_ONLY_NOT_A_RATIO')
        and len(first)==1 and first[0]['sha256']==sha(raw) and first[0]['workId']==d['workId'],'original fixture verdict')
   observed=first[0]['verified']; posting=d['posting']['projection']
   need((observed['mode'],observed['sourceRevision'],observed['workId'],observed['effectId'],observed['postedCreditMinor'],
         observed['currency'],observed['originalDeadlineAt'])==(mode,REVISION,d['workId'],receipt['effectId'],
         receipt['postedCreditMinor'],receipt['currency'],d['settlement']['originalDeadlineAt']),'signed verdict does not corroborate source')
   need((observed['fieldQualification'],observed['recognition'],observed['cash'])==('OPEN',None,None)
        and (posting['status'],posting['settlementReceiptDigest'],posting['recognizedNetProfit'],posting['attributableNetProfit'],
        posting['incrementalCash'])==('MATCHED_GROSS_POSTING',receipt['receiptDigest'],None,None,None),'fixture cannot establish field economics')
   posts=[call for call in d['settlement']['providerCalls'] if call['method']=='POST']
   need(len(posts)==trace['submissions']==1 and posts[0]['effectId']==receipt['effectId'],'original provider submissions')
   need(d['mode']==mode and d['sourceCut']['revision']==REVISION and d['sourceCut']['workingPatchSha256']==sha(b''),'original clean source')
   observed=(d['workId'],receipt['effectId'],check['competitorWorkId'],d['source']['sha256'],d['prior']['sha256'],
    receipt['effectHash'],d['review']['preparedAction'],receipt['postedCreditMinor'],len(d['settlement']['providerAttempts']),
    d['settlement']['final']['effect_status']=='verified',check['selectiveS5ReplayDenials'],d['posting']['qualification'])
   need(observed==tuple(trace[k] for k in ('work','effect','other','source','prior','digest','intent','finnorReceipt',
    'submissions','verified','scopeDenials','financeScope')) and trace['gross']==receipt['postedCreditMinor'],'original FINNOR comparison facts')
   need(trace['capacityCheck']=={k:check[k] for k in ('method','witnesses','competitiveDemandRefused','unrelatedWorkUnchanged',
    'reservationsCreated','unrelatedReservationsUnchanged')},'original allocation witnesses')
   need((source['source'],source['prior'],source['unrelated'])==(d['source'],d['prior'],d['review']['burst']),'original material/unrelated versions')
   for key,arm in [('firstSignedDocument','first'),('afterSignedDocument','after')]:
    docs=d['review'][arm]['manifest']['versions']['ic']['evidence']['documents']
    need([doc for doc in docs if doc['documentId']==source['source']['documentId']]==[source[key]],'original signed document')

def validate(f,tr,c,d,exact,inc,can,pem,reg):
 need(f['candidateCommit']==reg['candidateCommit']==REVISION,'commit')
 need([r['capability'] for r in reg['records']]==list(range(1,16)) and all(r['frontierX'] is None and not r['endToEndQualified'] and bool(r['sources']) and bool(r['blockedBy']) for r in reg['records']),'frontier falsely qualified')
 for k in ['authority','waits','durability']:ids(d[k],PROFILE)
 ids(tr,PROFILE);ids(c['signature'],PROFILE);ids(c['allocation'],PROFILE);ids(inc,PROFILE);ids(can['proof'],PROFILE)
 need([row[0] for row in f['traces']]==PROFILE,'registered trace provenance roster')
 for a,w,t,r in zip(d['authority'],d['waits'],d['durability'],tr):
  matrix=[[True,True,True],[False,False,True],[True,True,True],[True,False,True],[True,True,True]]
  need([x['observed'] for x in a['cuts']]==matrix and all(x['matches'] for x in a['cuts']),'permission matrix')
  need(w['resumedWork'] and w['sourceMatched'] and w['newSaverConnection'] and w['historyEntries']>=2,'persistent wake')
  elapsed=t['elapsedMsIncludingHarness']
  need(type(elapsed) in (int,float) and math.isfinite(elapsed) and 0<=elapsed<=28000 and t['deadlineMs']==28000,'comparator missed original deadline')
  adverse=r['id']!='ordinary'
  need(t['verified'] and t['finnorVerified'] and t['metFixtureDeadline'] and t['submissions']==t['posted']==t['finnorSubmissions']==1 and r['gross']==t['finnorPosted']=='3200','settlement')
  need(t['replacementWorker']==t['revokedForNewEffects']==adverse and (not adverse or t['phaseAtWorkerStop']=='unknown') and t['unrelatedWrites']==(100 if r['id']=='adverse-100' else 0),'uncertain recovery')
  need('NO_FIELD_RECOGNITION_OR_CASH' in r['financeScope'],'fixture masquerading as finance')
 cases=j(H/'cases.json');office=[a[0] for a in cases['office']]
 need([x['file'] for x in c['office']]==office==[x['file'] for x in can['office']],'workbook roster')
 for r,n,case in zip(c['office'],can['office'],cases['office'],strict=True):
  need(n['value']==case[3] and n['staleDenied'] and r['finnor']['expectedEdit'] and r['openpyxl']['expectedEdit'] and not r['finnor']['outsideDeclared'],'OOXML output') # openpyxl preservation is separately reported, never assumed.
 returns=[a[0] for a in cases['returns']];ids(c['financial']['rows'],returns);ids(can['returns'],returns)
 for r,raw in zip(c['financial']['rows'],can['returns'],strict=True):
  for k in ['irr','xirr']:
   v=r[k];need(v['finnor']==raw[k] and v['finnorMatchesOracle'],'wrong return')
   if v['expected']=='UNIQUE':need(v['calcMatchesScalarWhenUnique'] and abs(float(v['finnor']['rate'])-v['independentRoot'])<cases['rateAbsoluteTolerance'],'unique root')
   else:need(v['finnor']['error']==v['expected'],'false scalar')
 for b,obs,source in zip(can['proof'],c['signature'],tr,strict=True):
  p=base64.b64decode(b['canonical'],validate=True);sig=base64.b64decode(b['signature'],validate=True)
  need(b['selfVerified'] is True and b['changedRejected'] is True and len(p)==obs['bytes'] and json.loads(p)==source['intent'] and sha(p)==obs['sha256']==b['sha256'],'wrong intent/preimage')
  verify=verified_signature if len(p)<=32768 and len(pem)<=2048 and len(sig)==64 else check_signature
  verify(pem,sig,p)
  need(all(obs[k] is True for k in ('independentEd25519Verified','independentTamperRejected','hashMatch','matchedExactByteSignature','nativeVerified','nativeRejectedChanged')),'signature')
 for idx,mode in enumerate(PROFILE):
  x=c['allocation'][idx];need(x['fractionEnumeration']==[0] and x['optimum']==0 and x['finnorCompetitorRefused'] and x['unrelatedHoldStillPresent']>=1,'reservation')
 need([(x['id'],x['scenario'],x['solution'],x['originalFINNORComparison']) for x in exact]==[(i,s,v,m) for i in PROFILE for s,v,m in [('post-hold','0',True),('positive-sanity','1',None)]],'exact solver')
 for r in inc:
  exp=100 if r['id']=='adverse-100' else 1
  need(r['matchesFirstAndFinalSignedCuts'] and r['extraRevocationAndRestoreChecked'] and r['unrelatedVisibleDeltas']==0 and r['unrelatedActualSourceVersions']==exp,'incremental')
  h=r['history'];need(len(h)==exp+4 and all(x['entries']==(0 if x['label']=='extra permission negative control' else 1) for x in h),'current cuts')
def audit(D,mutate=False,registered_runner=None,joined_archive=None,expected_workload=None):
 f=j(D/'freeze.json')
 need(f['candidateCommit']==REVISION,'commit')
 if expected_workload is not None: need(f['workloadSha256']==expected_workload,'unregistered workload')
 runner=H if registered_runner is None else registered_runner
 keys={'cases.json','registry.json','candidate.mts','run.py','durability.py'};need(set(f['runnerSha256'])==keys,'registered source roster')
 for name in sorted(keys):need(sha((runner/name).read_bytes())==f['runnerSha256'][name],'source mismatch '+name)
 trace_bytes=(D/'cases-traces.json').read_bytes()
 need(sha(trace_bytes+(H/'cases.json').read_bytes())==f['workloadSha256'],'registered input bytes')
 tr=json.loads(trace_bytes); ids(tr,PROFILE)
 need(f['traces']==[[r['id'],r['inputReceiptSha256']] for r in tr],'original receipt roster')
 reg=j(H/'registry.json');c=j(D/'components.json');d=j(D/'durability.json');ex=j(D/'exact-scip.json');inc=j(D/'incremental.json');can=j(D/'candidate.json');pub=(D/'fixture-public.pem').read_bytes()
 check_solver_files(D,ex,tr)
 inputs=check_dataflow(D,runner,inc,tr)
 if joined_archive is not None: check_joined(joined_archive,tr,inputs)
 args=[f,tr,c,d,ex,inc,can,pub,reg];validate(*args)
 rejected=[]
 if mutate:
  import copy
  from cryptography.exceptions import InvalidSignature
  muts=[('duplicate-effect',(3,'durability',0,'posted'),2),('permission-leak',(3,'authority',0,'cuts',1,'observed'),[True,True,True]),('missing-100th-input',(5,2,'unrelatedActualSourceVersions'),99),('wrong-original-effect',(6,'proof',0,'signature'),can['proof'][1]['signature']),('ordinary-harm',(2,'office',0,'finnor','expectedEdit'),False),('false-unique-root',(2,'financial','rows',4,'irr','finnor','error'),'success'),('claim-inflation',(8,'records',2,'frontierX'),100),('dropped-portfolio-control',(4,1,'solution'),'0'),('shortcut-missing-replacement',(3,'durability',1,'replacementWorker'),False),('missing-case-equivalent',(3,'waits'),d['waits'][:-1]),
        ('missing-candidate-preimages',(6,'proof'),[]),('missing-candidate-workbook',(6,'office'),can['office'][:-1]),
        ('missing-candidate-returns',(6,'returns'),[]),('substituted-candidate-workbook',(6,'office',1,'file'),can['office'][0]['file']),
        ('different-financial-candidate',(6,'returns',0,'irr','rate'),'0'),('omitted-input-provenance',(0,'traces'),f['traces'][:-1])]
  for name,path,val in muts:
   z=copy.deepcopy(args);x=z
   for k in path[:-1]:x=x[k]
   x[path[-1]]=val
   try:validate(*z)
   except (ValueError,KeyError,TypeError,InvalidSignature,IndexError):rejected.append(name)
   else:raise AssertionError('mutation accepted: '+name)
 return {'schema':'finnor.v5.stage4-audit.v1','componentChecks':'passed','sourceEvidence':'ORIGINAL_FIXTURE_BYTES_MATCHED' if joined_archive is not None else 'MINIMIZED_HISTORICAL_TRACE','candidateCommit':f['candidateCommit'],'workloadSha256':f['workloadSha256'],'componentCapabilities':[1,5,6,7,8,9,12,13],'numNiches':15,'qualifiedEndToEndComparisons':0,'absoluteFieldProfit':None,'mutationsRejected':rejected}
if __name__=='__main__':
 p=argparse.ArgumentParser(description=__doc__)
 p.add_argument('result',type=Path,nargs='+',help='One or more evidence folders for the same registered comparison.')
 p.add_argument('--self-test',action='store_true')
 p.add_argument('--registered-runner-dir',type=Path,help='Exact original sources for a historical freeze.')
 p.add_argument('--joined-archive',type=Path,help='Match the full original joined fixture and verdict bytes.')
 p.add_argument('--expected-workload',help='Require this independently registered workload SHA-256.')
 a=p.parse_args()
 def run(path):return audit(path,a.self_test,a.registered_runner_dir,a.joined_archive,a.expected_workload)
 if len(a.result)==1:print(json.dumps(run(a.result[0]),indent=2))
 else:
  rows=[]
  for path in a.result:
   try: row={'status':'PASSED','result':run(path)}
   except Exception as err: row={'status':'REJECTED','errorType':type(err).__name__,'reason':str(err)}
   rows.append({'directory':str(path),**row})
  print(json.dumps({'schema':'finnor.v5.component-audit-batch.v1','packets':rows},indent=2))
  raise SystemExit(int(any(row['status']!='PASSED' for row in rows)))
