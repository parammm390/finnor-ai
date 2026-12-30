-- The ledger's daily range already has llm_calls_tenant_created_idx.
-- Only pending calls and unmetered completions can outlive their day.
-- Bound the wait and build in this transactional migration.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
CREATE INDEX llm_calls_outstanding_idx ON finnor_os.llm_calls (tenant_id, created_at)
  WHERE detail->>'spendState' = 'HELD'
     OR (status = 'completed' AND (input_tokens IS NULL OR output_tokens IS NULL));
