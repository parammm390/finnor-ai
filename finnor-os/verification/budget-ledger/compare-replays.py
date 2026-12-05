#!/usr/bin/env python3
import argparse,json,pathlib,math

def load(path):return json.loads(pathlib.Path(path).read_text())
def p95(values):return sorted(values)[max(0,math.ceil(.95*len(values))-1)] if values else None
def compare(baseline,candidate,output):
    roots=[pathlib.Path(baseline),pathlib.Path(candidate)]
    reconciled=[load(r/'independent-reconciliation.json') for r in roots]
    cpus=[load(r/'cpu-reconciled.json') for r in roots]
    outcomes=[load(r/'request-outcomes.json') for r in roots]
    if any(x['status']!='PASS' or x['smoke'] for x in reconciled):raise SystemExit('TWO_FULL_INDEPENDENTLY_RECONCILED_REPLAYS_REQUIRED')
    if reconciled[0]['fixtureHash']!=reconciled[1]['fixtureHash']:raise SystemExit('FROZEN_FIXTURE_MISMATCH')
    if not reconciled[0].get('harnessRevision') or reconciled[0]['harnessRevision']!=reconciled[1].get('harnessRevision'):raise SystemExit('HARNESS_REVISION_MISMATCH')
    phases={};counts_held=True
    for phase in ('busy','small','capability'):
        a,b=[x['admissionCpuMsPerCorrectAuthorizedDispatch'][phase] for x in reconciled]
        if not a or not b:raise SystemExit('EMPTY_CORRECT_DISPATCH_DENOMINATOR')
        count=[x['counts']['correctAuthorizedOnTime'][phase] for x in reconciled]
        counts_held &= count[0]==count[1]
        elapsed=[p95([o['elapsedMs'] for o in rows if o['phase']==phase]) for rows in outcomes]
        phases[phase]={'baselineAdmissionCpuMsPerDispatch':a,'candidateAdmissionCpuMsPerDispatch':b,'improvementFactor':a/b,'passes100x':a/b>=100,'correctOnTimeDispatches':count,'httpP95Ms':elapsed,'cpuTotals':[[t for t in c['totals'] if t['phase']==phase] for c in cpus]}
    aggregates={}
    for name,included in [('busyAndProvider',['busy','capability']),('wholeFixture',['busy','small','capability'])]:
        totals=[sum(next(t['cpuMs'] for t in cpus[i]['totals'] if t['phase']==p and t['category']=='admission') for p in included) for i in range(2)]
        denoms=[sum(reconciled[i]['counts']['correctAuthorizedOnTime'][p] for p in included) for i in range(2)]
        normalized=[totals[i]/denoms[i] for i in range(2)]
        aggregates[name]={'phases':included,'admissionCpuMs':totals,'correctAuthorizedDispatches':denoms,'cpuMsPerDispatch':normalized,'improvementFactor':normalized[0]/normalized[1],'passes100x':normalized[0]/normalized[1]>=100,'qualification':'Weighted trace result. Individual budget paths and the small control are disclosed separately; this ratio is not an individual-path performance claim.'}
    quota_held=all(x['counts']['providerAccepted']==8 and x['counts']['quotaRefusals']==4 and x['counts']['ambiguousRuns']==0 for x in reconciled)
    small_cpu=phases['small']['candidateAdmissionCpuMsPerDispatch']<=phases['small']['baselineAdmissionCpuMsPerDispatch']
    small_p95=phases['small']['httpP95Ms'][1]<=phases['small']['httpP95Ms'][0]
    result={'schema':'finnor.budget-recovery-comparison.v1','fixtureHash':reconciled[0]['fixtureHash'],'harnessRevision':reconciled[0]['harnessRevision'],'sources':[x['source'] for x in reconciled],'phases':phases,'aggregates':aggregates,
       'requestedAcceptance':{'scope':'Admission database CPU per correctly authorized dispatch in the frozen busy-tenant trace (busy model and capability phases), with quotas, legitimate admissions and deadlines held.','busyTraceAdmission100x':aggregates['busyAndProvider']['passes100x'],'correctOnTimeCountsHeld':counts_held,'realQuotaAndRefusalsHeld':quota_held,'passes':counts_held and quota_held and aggregates['busyAndProvider']['passes100x']},
       'gates':{'scope':'Additional conservative component checks; these are stricter than the requested weighted busy-trace CPU criterion.','independentAccounting':True,'correctOnTimeCountsHeld':counts_held,'realQuotaAndRefusalsHeld':quota_held,'busyAdmission100x':phases['busy']['passes100x'],'providerAdmission100x':phases['capability']['passes100x'],'smallAdmissionCpuNoRegression':small_cpu,'smallHttpP95NoRegression':small_p95,
                'overall':counts_held and quota_held and phases['busy']['passes100x'] and phases['capability']['passes100x'] and small_cpu and small_p95},
       'qualification':'Fresh recovered implementation and newly frozen workload only. The original pre-reset CPU measurements are historical and cannot qualify this tree. No live provider billing or end-to-end 100x service-speed claim.'}
    pathlib.Path(output).write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('baseline');p.add_argument('candidate');p.add_argument('output');a=p.parse_args();compare(a.baseline,a.candidate,a.output)
