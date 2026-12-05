#!/usr/bin/env python3
"""Finite structural and conservation checks against the actual first-admission SQL."""
import contextlib,hashlib,importlib.util,io,json,pathlib,re,tempfile,unittest

HERE=pathlib.Path(__file__).resolve().parent
def imported(name,path):
    spec=importlib.util.spec_from_file_location(name,path);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
offline=imported('offline_v3',HERE/'offline-attribution-v3.py')
prior_tests=imported('prior_tests',HERE/'test-offline-attribution-v2.py')
prior_tests.offline=offline
frozen=prior_tests.frozen;fixture=prior_tests.fixture

def production_statement():
    source=HERE.parents[1]/'packages/tools/src/llm-usage-ledger.ts'
    text=source.read_text()
    match=re.search(r'name:\s*"llm-first-admission-v1",\s*text:\s*`([^`]+)`',text,re.S)
    if not match:raise AssertionError('REAL_FIRST_ADMISSION_STATEMENT_REQUIRED')
    return source,match[1]

def materialize_trace(root,sql,prepared_name='llm-first-admission-v1'):
    root.mkdir()
    statements=[('transaction','BEGIN',.1,None),
        ('transaction','SET LOCAL statement_timeout = 10000',.2,None),
        ('transaction',"SELECT current_setting('app.tenant_id',true)",.3,None),
        ('settlement',sql,.4,prepared_name),('transaction','COMMIT',.5,None)]
    receipts=[];log=[]
    for rid,(category,statement,cpu,name) in enumerate(statements,1):
        receipts.append({'id':rid,'sqlTagId':rid,'pid':7,'phase':'busy','transaction':1,'category':category,
            'preparedName':name,'sql':statement,'sqlSha256':hashlib.sha256(statement.encode()).hexdigest(),
            'values':[],'error':None,'rowCount':1,'checkpoint':None,'lockHeldMs':[]})
        log.append(f'2026-12-05 00:00:00.000 UTC [7] LOG:  QUERY STATISTICS\n2026-12-05 00:00:00.000 UTC [7] DETAIL:  ! system usage stats:\n\t!\t{cpu/1000:.6f} s user, 0.000000 s system, 0.001000 s elapsed\n2026-12-05 00:00:00.000 UTC [7] STATEMENT:  /*budget-recovery:busy:{category}:{rid}*/ {statement}\n')
    (root/'queries.jsonl').write_text(''.join(json.dumps(row)+'\n' for row in receipts))
    (root/'postgres.log').write_text(''.join(log))
    history=[{'tenant_id':fixture['identities'][phase+'Tenant'],'accepted_day':'2026-12-05',
        'completed_tokens':fixture[phase]['historicalCalls']*(fixture[phase]['historicalInputTokens']+fixture[phase]['historicalOutputTokens']),
        'completed_unknown':0,'completed_calls':fixture[phase]['historicalCalls'],'historical_calls':fixture[phase]['historicalCalls'],
        'historical_input_tokens':fixture[phase]['historicalCalls']*fixture[phase]['historicalInputTokens'],
        'historical_output_tokens':fixture[phase]['historicalCalls']*fixture[phase]['historicalOutputTokens']} for phase in ('busy','small')]
    inputs={'database-exports.json':{'llm_calls':[],'llm_usage_attempts':None,'canonical_llm_daily':history,'api_rate_limits':[],
        'capability_runs':[],'provider_budget_reservations':None,'job_delivery_attempts':[],'jobs':[]},
        'request-outcomes.json':[],'model-provider-journal.json':[],'provider-journal.json':[],
        'provenance.json':{'fixtureHash':'offline-v3-self-check-only','source':{},'smoke':True}}
    for name,value in inputs.items():(root/name).write_text(json.dumps(value))
    with contextlib.redirect_stdout(io.StringIO()):frozen.analyze(root)

class ExistingAllocationCompatibilityTests(prior_tests.OfflineAttributionTests):
    """Repeat all v2 counterexamples against the new separately versioned code."""

class AdmissionCteTests(unittest.TestCase):
    def test_real_production_statement_counts_as_admission(self):
        _,sql=production_statement()
        targets=offline.admission_cte_targets(sql)
        self.assertEqual(targets,[{'cte':'invocation','operation':'INSERT','relation':'finnor_os.llm_invocation_runs'},
            {'cte':'attempt','operation':'INSERT','relation':'finnor_os.llm_usage_attempts'}])
        self.assertEqual(offline.corrected_category(sql,'settlement'),'admission')
        offline.validate_named_admission({'preparedName':'llm-first-admission-v1','sql':sql},'admission')

    def test_comments_literals_and_quoted_targets_do_not_change_write_operations(self):
        _,sql=production_statement()
        sql=sql.replace('WITH policy',"WITH /* INSERT INTO llm_usage_settlements ) */ policy",1)
        sql=sql.replace('SELECT b.daily_token_budget',"SELECT 'DELETE FROM llm_calls )'::text AS decoy,b.daily_token_budget",1)
        for name in ['llm_invocation_runs','llm_usage_attempts']:
            sql=sql.replace('finnor_os.'+name,'"finnor_os"."'+name+'"')
        self.assertEqual(offline.corrected_category(sql+';','settlement'),'admission')

    def test_references_and_other_write_targets_are_not_admission_ctes(self):
        _,sql=production_statement()
        examples=[
            'WITH policy AS (SELECT 1), eligible AS (SELECT 1), invocation AS (SELECT id FROM finnor_os.llm_invocation_runs), attempt AS (SELECT id FROM finnor_os.llm_usage_attempts) SELECT * FROM attempt',
            'WITH receipt AS (SELECT id FROM finnor_os.llm_usage_attempts) UPDATE finnor_os.llm_calls SET input_tokens=2 FROM receipt',
            'WITH receipt AS (INSERT INTO finnor_os.llm_usage_settlements(attempt_id) SELECT id FROM finnor_os.llm_usage_attempts RETURNING attempt_id) SELECT * FROM receipt',
            sql.replace('INSERT INTO finnor_os.llm_usage_attempts','INSERT INTO finnor_os.llm_usage_settlements'),
            sql.replace('INSERT INTO finnor_os.llm_usage_attempts','INSERT INTO other_schema.llm_usage_attempts'),
            sql.replace('ON CONFLICT (id) DO NOTHING','ON CONFLICT (id) DO UPDATE SET id=EXCLUDED.id'),
            sql.replace('WITH policy','WITH RECURSIVE policy',1),
            sql+'; SELECT 1',
            sql.replace('), eligible AS MATERIALIZED (',', eligible AS MATERIALIZED (',1),
        ]
        for example in examples:
            with self.subTest(sql=example[:100]):
                self.assertIsNone(offline.admission_cte_targets(example))
                self.assertEqual(offline.corrected_category(example,'settlement'),'settlement')

    def test_unrecognized_named_admission_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix='offline-budget-v3-reject-') as temp:
            root=pathlib.Path(temp)/'raw';destination=pathlib.Path(temp)/'corrected'
            materialize_trace(root,'WITH attempt AS (SELECT id FROM finnor_os.llm_usage_attempts) SELECT * FROM attempt')
            with self.assertRaisesRegex(ValueError,'UNRECOGNIZED_NAMED_FIRST_ADMISSION_SQL'):
                offline.run(root,destination)

    def test_full_combined_transaction_moves_to_admission_with_conservation(self):
        _,sql=production_statement()
        with tempfile.TemporaryDirectory(prefix='offline-budget-v3-') as temp:
            root=pathlib.Path(temp)/'raw';destination=pathlib.Path(temp)/'corrected'
            materialize_trace(root,sql)
            original_query=offline.sha_file(root/'queries.jsonl');original_cpu=offline.sha_file(root/'cpu-reconciled.json')
            result=offline.run(root,destination)
            self.assertEqual(result['directCategoryChanges'],1)
            self.assertEqual(result['allocationChanges'],5)
            cpu=json.loads((destination/'cpu-reconciled.json').read_text())
            self.assertAlmostEqual(sum(r['cpuMs'] for r in cpu['totals']),1.5)
            self.assertAlmostEqual(sum(r['cpuMs'] for r in cpu['totals'] if r['category']=='admission'),1.5)
            self.assertEqual(sum(r['queries'] for r in cpu['totals']),5)
            self.assertEqual(offline.sha_file(root/'queries.jsonl'),original_query)
            self.assertEqual(offline.sha_file(root/'cpu-reconciled.json'),original_cpu)
            self.assertEqual(offline.sha_file(root/'debit-ledger.csv'),offline.sha_file(destination/'debit-ledger.csv'))
            audit=json.loads((destination/'classification-correction.json').read_text())
            self.assertEqual({r['id'] for r in audit['allocationChanges']},{1,2,3,4,5})
            self.assertEqual(audit['directCategoryChanges'][0]['dataModifyingCteTargets'],offline.admission_cte_targets(sql))
            self.assertTrue(all(r['totalCpuConserved'] and r['queryAndSampleCountsConserved'] for r in audit['phaseConservation']))

if __name__=='__main__':
    source,sql=production_statement()
    print(json.dumps({'actualSqlSource':str(source),'actualSourceSha256':offline.sha_file(source),
        'actualSqlSha256':hashlib.sha256(sql.encode()).hexdigest(),'offlineAnalyzerSha256':offline.sha_file(HERE/'offline-attribution-v3.py')}),flush=True)
    unittest.main(verbosity=2)
