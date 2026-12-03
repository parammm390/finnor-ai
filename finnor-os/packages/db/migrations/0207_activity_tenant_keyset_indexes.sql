-- /api/activity seeks and orders by the exact (timestamp, id) tuple within
-- a tenant. Parent, execution-state and lease indexes cannot serve that order.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS work_events_tenant_created_id_idx
  ON finnor_os.work_events (tenant_id, created_at, id);

CREATE INDEX IF NOT EXISTS workflow_steps_tenant_updated_id_idx
  ON finnor_os.workflow_steps (tenant_id, updated_at, id);

CREATE INDEX IF NOT EXISTS computer_steps_tenant_created_id_idx
  ON finnor_os.computer_steps (tenant_id, created_at, id);
