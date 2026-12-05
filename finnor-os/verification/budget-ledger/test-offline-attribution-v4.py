#!/usr/bin/env python3
"""Finite failed-checkpoint boundary, rejection and full-cost conservation tests."""
import contextlib,copy,hashlib,importlib.util,io,json,pathlib,tempfile,unittest

HERE=pathlib.Path(__file__).resolve().parent
def imported(name,path):
    spec=importlib.util.spec_from_file_location(name,path);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
offline=imported('offline_v4',HERE/'offline-attribution-v4.py')
prior=imported('prior_v3_tests',HERE/'test-offline-attribution-v3.py')
prior.offline=offline;prior.prior_tests.offline=offline
frozen=prior.frozen

def failed_rows():
    statements=[
        ('transaction','BEGIN ISOLATION LEVEL READ COMMITTED',None),
        ('transaction','SET LOCAL search_path = finnor_os, public',None),
        ('transaction','SET LOCAL statement_timeout = 10000',None),
        ('transaction',"SELECT set_config('app.tenant_id', $1, true)",1),
        ('transaction',"SELECT set_config('app.user_id', $1, true)",1),
        ('transaction',"SELECT current_setting('app.tenant_id', true) AS tenant_id",1),
        ('handler',"SELECT id FROM finnor_os.jobs WHERE id=$1::uuid AND tenant_id=$2::uuid AND status='running' AND claim_token=$3::uuid AND claim_fence=$4 AND lease_owner=$5 AND lease_expires_at>clock_timestamp() FOR SHARE",1),
        ('handler',"SELECT id FROM finnor_os.users WHERE tenant_id=$1::uuid AND id=$2::uuid AND status='active' AND role='owner' FOR SHARE",1),
        ('handler','SELECT revision FROM finnor_os.authority_states WHERE tenant_id=$1::uuid FOR SHARE',1),
        ('admission','SAVEPOINT provider_budget_dispatch',None),
        ('admission','INSERT INTO finnor_os.provider_budget_dispatches(tenant_id,attempt_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING attempt_id',1),
        ('handler','SELECT pg_advisory_xact_lock(hashtextextended($1,0))',1),
        ('admission','SELECT *,accepted_day::text FROM finnor_os.provider_budget_reservations WHERE tenant_id=$1::uuid AND provider=$2 AND metric=$3 AND reservation_key=$4 FOR UPDATE',0),
        ('admission',"SELECT count FROM finnor_os.api_rate_limits WHERE bucket_key=$1 AND window_started_at=($2::date::timestamp AT TIME ZONE 'UTC') FOR UPDATE",0),
        ('admission','SELECT id FROM finnor_os.provider_budget_grants WHERE tenant_id=$1 AND remaining>=$2 ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1',0),
        ('admission','SELECT pg_advisory_xact_lock(hashtextextended($1,0))',1),
        ('admission','SELECT id FROM finnor_os.provider_budget_grants WHERE tenant_id=$1 AND remaining>=$2 ORDER BY id FOR UPDATE LIMIT 1',0),
        ('admission','SELECT pg_advisory_xact_lock(hashtextextended($1,0))',1),
        ('admission','SELECT id,remaining FROM finnor_os.provider_budget_grants WHERE tenant_id=$1 AND remaining>0 ORDER BY id FOR UPDATE',0),
        ('admission',"SELECT count FROM finnor_os.api_rate_limits WHERE bucket_key=$1 AND window_started_at=($2::date::timestamp AT TIME ZONE 'UTC') FOR UPDATE",1),
        ('admission','ROLLBACK TO SAVEPOINT provider_budget_dispatch',None),
        ('admission','RELEASE SAVEPOINT provider_budget_dispatch',None),
        ('transaction','ROLLBACK',None),
    ]
    return [{'id':rid,'sqlTagId':rid,'pid':7,'phase':'capability','transaction':1,'category':category,
        'preparedName':None,'sql':sql,'sqlSha256':hashlib.sha256(sql.encode()).hexdigest(),
        'values':[],'error':None,'rowCount':count,'checkpoint':None,'lockHeldMs':[]}
        for rid,(category,sql,count) in enumerate(statements,1)]

def materialize_failed_trace(root,rows):
    # Reuse the prior minimal independent-accounting fixture, then replace only
    # its synthetic protocol receipts. These CPU numbers are finite test data.
    prior.materialize_trace(root,prior.production_statement()[1])
    lines=[]
    for row in rows:
        rid=row['id'];cpu=rid/100
        lines.append(f"2026-12-05 00:00:00.000 UTC [7] LOG:  QUERY STATISTICS\n2026-12-05 00:00:00.000 UTC [7] DETAIL:  ! system usage stats:\n\t!\t{cpu/1000:.6f} s user, 0.000000 s system, 0.001000 s elapsed\n2026-12-05 00:00:00.000 UTC [7] STATEMENT:  /*budget-recovery:capability:{row['category']}:{rid}*/ {row['sql']}\n")
    (root/'queries.jsonl').write_text(''.join(json.dumps(row)+'\n' for row in rows))
    (root/'postgres.log').write_text(''.join(lines))
    with contextlib.redirect_stdout(io.StringIO()):frozen.analyze(root)

class ExistingAllocationCompatibilityTests(prior.ExistingAllocationCompatibilityTests):
    """Keep every v2 counterexample under the new version."""

class AdmissionCteCompatibilityTests(prior.AdmissionCteTests):
    """Keep every v3 real-CTE and context conservation assertion."""

class FailedProviderCheckpointTests(unittest.TestCase):
    def test_complete_actual_control_shape_includes_every_context_and_fence(self):
        rows=failed_rows();witness=offline.failed_checkpoint_transaction(rows)
        self.assertEqual(witness['receiptIds'],list(range(1,24)))
        self.assertEqual(witness['contextReceiptIds'],[1,2,3,4,5,6,23])
        self.assertEqual([f['receiptId'] for f in witness['fences']],[7,8,9])
        self.assertEqual(witness['rawNonAdmissionReceiptIds'],[1,2,3,4,5,6,7,8,9,12,23])
        self.assertTrue(witness['completeTransactionChargedToAdmission'])

    def test_successful_checkpoint_keeps_prior_full_dispatch_allocation(self):
        rows=failed_rows();rows.pop(20);rows[-1]['sql']='COMMIT';rows[-2]['checkpoint']='dispatch'
        self.assertIsNone(offline.failed_checkpoint_transaction(rows))
        self.assertEqual(offline.final_allocation('handler',{'handler','admission'},{'dispatch'}),'admission')

    def test_read_only_references_and_other_savepoint_owners_do_not_match(self):
        for sql in ["SELECT 'SAVEPOINT provider_budget_dispatch' AS evidence",'SELECT * FROM finnor_os.provider_budget_dispatches','SAVEPOINT another_owner']:
            row=failed_rows()[0];row['sql']=sql
            self.assertIsNone(offline.failed_checkpoint_transaction([row]))

    def test_first_budget_writes_then_second_budget_refusal_is_one_boundary(self):
        rows=failed_rows()
        extra=['INSERT INTO finnor_os.provider_budget_grants(id) VALUES($1)',
            'UPDATE finnor_os.api_rate_limits SET count=count+1 WHERE bucket_key=$1',
            'INSERT INTO finnor_os.provider_budget_reservations(id) VALUES($1)',
            'INSERT INTO finnor_os.provider_budget_dispatch_debits(attempt_id) VALUES($1)']
        inserted=[]
        for sql in extra:
            row=copy.deepcopy(rows[10]);row['sql']=sql;row['sqlSha256']=hashlib.sha256(sql.encode()).hexdigest();inserted.append(row)
        rows[19:19]=inserted
        for rid,row in enumerate(rows,1):row['id']=row['sqlTagId']=rid
        witness=offline.failed_checkpoint_transaction(rows)
        self.assertEqual(witness['receiptIds'],list(range(1,len(rows)+1)))
        self.assertEqual(witness['outerRollbackReceiptId'],len(rows))

    def test_unknown_owned_boundaries_abort_instead_of_hiding_cost(self):
        variants=[]
        def altered(index,sql):
            rows=failed_rows();rows[index]['sql']=sql;variants.append(rows)
        altered(-1,'COMMIT')
        altered(20,'ROLLBACK TO provider_budget_dispatch')
        altered(21,'RELEASE SAVEPOINT other_owner')
        altered(10,'INSERT INTO other_schema.provider_budget_dispatches(id) VALUES($1)')
        altered(12,'SELECT * FROM finnor_os.provider_budget_settlements')
        altered(13,'DELETE FROM finnor_os.work_items WHERE id=$1')
        altered(6,'SELECT id FROM finnor_os.jobs WHERE tenant_id=$1 FOR SHARE')
        altered(9,'SAVEPOINT provider_budget_dispatch; SELECT 1')
        for mutation in ['missing_release','duplicate_savepoint','wrong_phase','wrong_backend','wrong_transaction','failed_fence','sql_error','accepted_checkpoint']:
            rows=failed_rows()
            if mutation=='missing_release':rows.pop(21)
            elif mutation=='duplicate_savepoint':rows[12]['sql']='SAVEPOINT provider_budget_dispatch'
            elif mutation=='wrong_phase':rows[0]['phase']='busy'
            elif mutation=='wrong_backend':rows[0]['pid']=8
            elif mutation=='wrong_transaction':rows[0]['transaction']=2
            elif mutation=='failed_fence':rows[6]['rowCount']=0
            elif mutation=='sql_error':rows[6]['error']={'message':'fixture error'}
            elif mutation=='accepted_checkpoint':rows[10]['checkpoint']='accepted'
            variants.append(rows)
        for rows in variants:
            with self.subTest(shape=[r['sql'] for r in rows]):
                with self.assertRaisesRegex(ValueError,'UNRECOGNIZED_FAILED_PROVIDER_CHECKPOINT'):
                    offline.failed_checkpoint_transaction(rows)

    def test_full_failed_transaction_cost_is_charged_and_every_receipt_conserved(self):
        rows=failed_rows()
        with tempfile.TemporaryDirectory(prefix='offline-budget-v4-') as temp:
            root=pathlib.Path(temp)/'raw';destination=pathlib.Path(temp)/'corrected'
            materialize_failed_trace(root,rows)
            original_queries=offline.sha_file(root/'queries.jsonl');original_cpu=offline.sha_file(root/'cpu-reconciled.json')
            result=offline.run(root,destination)
            self.assertEqual(result['failedCheckpointTransactions'],1)
            self.assertEqual(result['directCategoryChanges'],11)
            self.assertEqual(result['allocationChanges'],11)
            cpu=json.loads((destination/'cpu-reconciled.json').read_text())
            expected=sum(row['id']/100 for row in rows)
            self.assertAlmostEqual(sum(r['cpuMs'] for r in cpu['totals']),expected)
            self.assertAlmostEqual(sum(r['cpuMs'] for r in cpu['totals'] if r['category']=='admission'),expected)
            self.assertEqual(sum(r['queries'] for r in cpu['totals']),23)
            self.assertEqual(sum(r['samples'] for r in cpu['totals']),23)
            self.assertEqual(offline.sha_file(root/'queries.jsonl'),original_queries)
            self.assertEqual(offline.sha_file(root/'cpu-reconciled.json'),original_cpu)
            self.assertEqual(offline.sha_file(root/'debit-ledger.csv'),offline.sha_file(destination/'debit-ledger.csv'))
            audit=json.loads((destination/'classification-correction.json').read_text())
            self.assertEqual(audit['failedCheckpointTransactions'][0]['receiptIds'],list(range(1,24)))
            self.assertEqual({r['reason'] for r in audit['allocationChanges']},{'FAILED_PROVIDER_CHECKPOINT_TRANSACTION'})
            self.assertTrue(all(r['totalCpuConserved'] and r['queryAndSampleCountsConserved'] for r in audit['phaseConservation']))

    def test_unrecognized_owner_aborts_end_to_end_before_reconciliation(self):
        rows=failed_rows();rows[-1]['sql']='COMMIT'
        with tempfile.TemporaryDirectory(prefix='offline-budget-v4-reject-') as temp:
            root=pathlib.Path(temp)/'raw';destination=pathlib.Path(temp)/'corrected'
            materialize_failed_trace(root,rows)
            original=offline.sha_file(root/'queries.jsonl')
            with self.assertRaisesRegex(ValueError,'UNRECOGNIZED_FAILED_PROVIDER_CHECKPOINT'):
                offline.run(root,destination)
            self.assertEqual(offline.sha_file(root/'queries.jsonl'),original)

    def test_one_transaction_cannot_hide_receipts_in_a_second_phase(self):
        rows=failed_rows();rows[4]['phase']='busy'
        with tempfile.TemporaryDirectory(prefix='offline-budget-v4-phase-') as temp:
            path=pathlib.Path(temp)/'queries.jsonl'
            path.write_text(''.join(json.dumps(row)+'\n' for row in rows))
            with self.assertRaisesRegex(ValueError,'UNRECOGNIZED_FAILED_PROVIDER_CHECKPOINT:MIXED_PHASE'):
                offline.scan_failed_checkpoints(path,open)

if __name__=='__main__':
    source,sql=prior.production_statement()
    print(json.dumps({'actualSqlSource':str(source),'actualSourceSha256':offline.sha_file(source),
        'actualSqlSha256':hashlib.sha256(sql.encode()).hexdigest(),'offlineAnalyzerSha256':offline.sha_file(HERE/'offline-attribution-v4.py')}),flush=True)
    unittest.main(verbosity=2)
