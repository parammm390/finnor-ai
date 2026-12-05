#!/usr/bin/env python3
"""Finite counterexamples for offline allocation; no database or provider calls."""
import contextlib,hashlib,importlib.util,io,json,pathlib,tempfile,unittest

HERE=pathlib.Path(__file__).resolve().parent
def imported(name,path):
    spec=importlib.util.spec_from_file_location(name,path);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
offline=imported('offline',HERE/'offline-attribution-v2.py')
frozen=imported('frozen',HERE/'analyze-replay.py')
fixture=json.loads((HERE/'frozen-recovery-fixture.json').read_text())

class OfflineAttributionTests(unittest.TestCase):
    def test_insert_target_overrides_referenced_source_table(self):
        sql='INSERT INTO "finnor_os"."llm_calls" (id) SELECT id FROM finnor_os.llm_usage_attempts'
        self.assertEqual(offline.corrected_category(sql,'admission'),'settlement')
        self.assertEqual(offline.corrected_category('INSERT INTO finnor_os.llm_usage_attempts (id) SELECT id FROM finnor_os.llm_calls','settlement'),'admission')
        self.assertEqual(offline.corrected_category('SELECT sum(input_tokens) FROM llm_calls','admission'),'admission')

    def test_normalization_preserves_identifiers_and_sql_order(self):
        self.assertEqual(offline.normalize_sql("/* recorder */ SELECT set_config('tenant',$1,true)"),offline.normalize_sql('SELECT set_config($3, $1, $4)'))
        self.assertEqual(offline.normalize_sql("SELECT '-- comment-like text /* */'"),offline.normalize_sql('SELECT $1'))
        self.assertNotEqual(offline.normalize_sql('SELECT "A" FROM one'),offline.normalize_sql('SELECT "a" FROM one'))
        self.assertNotEqual(offline.normalize_sql('SELECT a FROM one'),offline.normalize_sql('SELECT a FROM two'))

    def test_buffer_ambiguity_is_retained_and_totals_conserved(self):
        def row(queryid,query,hits,reads):return {'queryid':queryid,'query':query,'role':'finnor_app','toplevel':True,**{key:1 if key in ('calls','rows') else hits if key=='shared_blks_hit' else reads if key=='shared_blks_read' else 0 for key in offline.COUNTERS}}
        rows=[row('a','SELECT value FROM known WHERE id=$1',7,2),row('b','BEGIN',3,1),row('c','SELECT x FROM absent',5,4)]
        usage={offline.normalize_sql('SELECT value FROM known WHERE id=$9'):{'categories':{'admission'},'count':1,'examples':[1]},offline.normalize_sql('BEGIN'):{'categories':{'admission','handler'},'count':2,'examples':[2,3]}}
        result=offline.attribute_buffers(rows,usage)
        self.assertEqual([r['allocation'] for r in result['rows']],['admission','mixed_same_sql_shape','unmatched'])
        self.assertEqual(result['phaseTotals']['shared_blks_hit'],15)
        self.assertEqual(result['phaseTotals']['shared_blks_read'],7)
        self.assertTrue(result['counterConservation'])

    def test_selected_completion_and_context_move_without_changing_total_cpu(self):
        with tempfile.TemporaryDirectory(prefix='offline-budget-attribution-') as temp:
            root=pathlib.Path(temp)/'raw';root.mkdir();destination=pathlib.Path(temp)/'corrected'
            statements=[('transaction','BEGIN',.1),('settlement','SELECT id FROM finnor_os.llm_usage_attempts FOR UPDATE',.2),('admission','INSERT INTO finnor_os.llm_calls (id) SELECT id FROM finnor_os.llm_usage_attempts',.3),('settlement','INSERT INTO finnor_os.llm_usage_settlements (id) VALUES ($1)',.4),('transaction','COMMIT',.5)]
            receipts=[];log=[]
            for rid,(category,sql,cpu) in enumerate(statements,1):
                receipts.append({'id':rid,'sqlTagId':rid,'pid':7,'phase':'busy','transaction':1,'category':category,'sql':sql,'sqlSha256':hashlib.sha256(sql.encode()).hexdigest(),'values':[],'error':None,'rowCount':1,'checkpoint':None,'lockHeldMs':[]})
                log.append(f'2026-12-05 00:00:00.000 UTC [7] LOG:  QUERY STATISTICS\n2026-12-05 00:00:00.000 UTC [7] DETAIL:  ! system usage stats:\n\t!\t{cpu/1000:.6f} s user, 0.000000 s system, 0.001000 s elapsed\n2026-12-05 00:00:00.000 UTC [7] STATEMENT:  /*budget-recovery:busy:{category}:{rid}*/ {sql}\n')
            (root/'queries.jsonl').write_text(''.join(json.dumps(row)+'\n' for row in receipts));(root/'postgres.log').write_text(''.join(log))
            history=[{'tenant_id':fixture['identities'][phase+'Tenant'],'accepted_day':'2026-12-05','completed_tokens':fixture[phase]['historicalCalls']*(fixture[phase]['historicalInputTokens']+fixture[phase]['historicalOutputTokens']),'completed_unknown':0,'completed_calls':fixture[phase]['historicalCalls'],'historical_calls':fixture[phase]['historicalCalls'],'historical_input_tokens':fixture[phase]['historicalCalls']*fixture[phase]['historicalInputTokens'],'historical_output_tokens':fixture[phase]['historicalCalls']*fixture[phase]['historicalOutputTokens']} for phase in ('busy','small')]
            inputs={'database-exports.json':{'llm_calls':[],'llm_usage_attempts':None,'canonical_llm_daily':history,'api_rate_limits':[],'capability_runs':[],'provider_budget_reservations':None,'job_delivery_attempts':[],'jobs':[]},'request-outcomes.json':[],'model-provider-journal.json':[],'provider-journal.json':[],'provenance.json':{'fixtureHash':'offline-cpu-self-check-only','source':{},'smoke':True}}
            for name,value in inputs.items():(root/name).write_text(json.dumps(value))
            with contextlib.redirect_stdout(io.StringIO()):frozen.analyze(root)
            original_hash=offline.sha_file(root/'queries.jsonl');original_cpu_hash=offline.sha_file(root/'cpu-reconciled.json')
            result=offline.run(root,destination)
            self.assertEqual(result['directCategoryChanges'],1);self.assertEqual(result['allocationChanges'],3)
            cpu=json.loads((destination/'cpu-reconciled.json').read_text());totals=cpu['totals']
            self.assertAlmostEqual(sum(r['cpuMs'] for r in totals),1.5)
            self.assertAlmostEqual(sum(r['cpuMs'] for r in totals if r['category']=='settlement'),1.5)
            self.assertEqual(sum(r['queries'] for r in totals),5)
            self.assertEqual(offline.sha_file(root/'queries.jsonl'),original_hash)
            self.assertEqual(offline.sha_file(root/'cpu-reconciled.json'),original_cpu_hash)
            self.assertEqual(offline.sha_file(root/'debit-ledger.csv'),offline.sha_file(destination/'debit-ledger.csv'))
            changes=json.loads((destination/'classification-correction.json').read_text())
            self.assertEqual({r['id'] for r in changes['allocationChanges']},{1,3,5})
            self.assertTrue(all(r['totalCpuConserved'] for r in changes['phaseConservation']))

if __name__=='__main__':unittest.main(verbosity=2)
