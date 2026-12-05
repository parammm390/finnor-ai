#!/usr/bin/env python3
"""Finite CPU attribution counterexamples; no database or production imports."""
import contextlib,importlib.util,io,json,pathlib,tempfile

spec=importlib.util.spec_from_file_location('reconcile',pathlib.Path(__file__).with_name('analyze-replay.py'))
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
fixture=json.loads(pathlib.Path(__file__).with_name('frozen-recovery-fixture.json').read_text())

def sample(pid,tag,event,cpu):
    return (f'2026-12-05 00:00:00.000 UTC [{pid}] LOG:  {event} STATISTICS\n'
            f'2026-12-05 00:00:00.000 UTC [{pid}] DETAIL:  ! system usage stats:\n'
            f'\t!\t{cpu/1000:.6f} s user, 0.000000 s system, 0.001000 s elapsed\n'
            f'2026-12-05 00:00:00.000 UTC [{pid}] STATEMENT:  /*budget-recovery:busy:admission:{tag}*/ SELECT $1\n')

def run(log):
    with tempfile.TemporaryDirectory(prefix='budget-profiler-check-') as temp:
        root=pathlib.Path(temp);rows=[]
        for rid,tag,pid,tx,cat,sql in [(1,1,7,1,'transaction','BEGIN'),(2,2,7,1,'admission','SELECT sum(input_tokens) FROM llm_calls'),(3,2,7,1,'admission','SELECT sum(input_tokens) FROM llm_calls'),(4,4,7,1,'transaction','COMMIT'),(5,5,7,None,'handler','SELECT 1'),(6,2,8,None,'admission','SELECT sum(input_tokens) FROM llm_calls')]:
            rows.append({'id':rid,'sqlTagId':tag,'pid':pid,'phase':'busy','transaction':tx,'category':cat,'sql':sql,'error':None,'rowCount':1,'checkpoint':None,'lockHeldMs':[],'preparedName':'DELIBERATELY_NOT_AN_IDENTITY'})
        (root/'queries.jsonl').write_text(''.join(json.dumps(r)+'\n' for r in rows));(root/'postgres.log').write_text(log)
        # Synthetic bookkeeping permits these finite tests to isolate CPU
        # attribution. These rows are test inputs, never replay evidence.
        history=[{'tenant_id':fixture['identities'][phase+'Tenant'],'accepted_day':'2026-12-05','completed_tokens':fixture[phase]['historicalCalls']*(fixture[phase]['historicalInputTokens']+fixture[phase]['historicalOutputTokens']),'completed_unknown':0,'completed_calls':fixture[phase]['historicalCalls'],'historical_calls':fixture[phase]['historicalCalls'],'historical_input_tokens':fixture[phase]['historicalCalls']*fixture[phase]['historicalInputTokens'],'historical_output_tokens':fixture[phase]['historicalCalls']*fixture[phase]['historicalOutputTokens']} for phase in ('busy','small')]
        for name,value in [('database-exports.json',{'llm_calls':[],'llm_usage_attempts':None,'canonical_llm_daily':history,'api_rate_limits':[],'capability_runs':[],'provider_budget_reservations':None,'job_delivery_attempts':[],'jobs':[]}),('request-outcomes.json',[]),('model-provider-journal.json',[]),('provider-journal.json',[]),('provenance.json',{'fixtureHash':'cpu-only-self-check','source':{},'smoke':True})]:(root/name).write_text(json.dumps(value))
        failed=False
        with contextlib.redirect_stdout(io.StringIO()):
            try:module.analyze(root)
            except SystemExit:failed=True
        return json.loads((root/'cpu-reconciled.json').read_text()),failed

events=[(7,1,'QUERY',.1),(7,2,'PARSE MESSAGE',.2),(7,2,'BIND MESSAGE',.3),(8,2,'BIND MESSAGE',.9),(7,2,'EXECUTE MESSAGE',.4),(8,2,'EXECUTE MESSAGE',1.0),(7,2,'BIND MESSAGE',.5),(7,2,'EXECUTE MESSAGE',.6),(7,4,'QUERY',.7),(7,5,'QUERY',.8)]
log=''.join(sample(*event) for event in events)
cpu,failed=run(log)
assert not failed
assert cpu['unmatchedSamples']==[]
assert cpu['unmatchedRequiredReceipts']==[]
admission=next(t for t in cpu['totals'] if t['category']=='admission')
handler=next(t for t in cpu['totals'] if t['category']=='handler')
assert abs(admission['cpuMs']-4.7)<1e-12
assert abs(handler['cpuMs']-.8)<1e-12
assert admission['queries']==5
assert admission['samples']==9
assert admission['historicalSums']==3
cpu,failed=run(log+sample(7,999,'QUERY',20))
assert failed and len(cpu['unmatchedSamples'])==1
cpu,failed=run(log.replace(sample(7,2,'EXECUTE MESSAGE',.4),''))
assert failed and len(cpu['unmatchedRequiredReceipts'])==1
cpu,failed=run(log+sample(7,5,'QUERY',20))
assert failed and len(cpu['unmatchedSamples'])==1
print('PASS: 11 finite CPU attribution assertions; interleaved PIDs, reused prepared tags, all protocol CPU, transaction context, missing and duplicate evidence.')
