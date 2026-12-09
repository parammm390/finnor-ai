-- Fixtures use canonical parents and ordinary triggers. Each cohort has the same
-- mix of five feed sources. The last four cases land in the same poll window.
SET LOCAL search_path = finnor_os, public;
SET LOCAL app.test_vertical_mode = 'explicit';

CREATE TEMP TABLE activity_tenants (tenant_id uuid, actor_id uuid, label text, cases int) ON COMMIT DROP;
INSERT INTO activity_tenants VALUES
  ('00000000-0000-4000-8000-000000000101', '00000000-0000-4000-8000-000000000111', 'small', 200),
  ('00000000-0000-4000-8000-000000000102', '00000000-0000-4000-8000-000000000112', 'large', 20000);

INSERT INTO tenants (id, name) SELECT tenant_id, 'Activity replay ' || label FROM activity_tenants;
-- The feed still serves historical calls. Only the legacy vertical can own
-- those rows, so give these replay cohorts recorded legacy assignments.
INSERT INTO tenant_vertical_assignments (tenant_id, vertical_key, source_system, created_by)
  SELECT tenant_id, 'water', 'activity-replay:legacy-history', 'fixture' FROM activity_tenants;
INSERT INTO users (id, tenant_id, email, role)
  SELECT actor_id, tenant_id, label || '@activity.example.test', 'owner' FROM activity_tenants;
INSERT INTO users (id, tenant_id, email, role, status)
  SELECT '00000000-0000-4000-8000-000000000113', tenant_id, 'suspended@activity.example.test', 'participant', 'suspended'
  FROM activity_tenants WHERE label = 'large';

CREATE TEMP TABLE activity_accounts ON COMMIT DROP AS
  SELECT tenant_id, gen_random_uuid() AS account_id, gen_random_uuid() AS profile_id FROM activity_tenants;
INSERT INTO application_accounts (id, tenant_id, account_key, application, provider, display_name)
  SELECT account_id, tenant_id, 'deal-portal', 'deal-portal', 'steel', 'Diligence portal' FROM activity_accounts;
INSERT INTO auth_profiles (id, tenant_id, auth_profile_ref, principal_type, principal_id, application_account_id)
  SELECT profile_id, tenant_id, 'deal-portal-read', 'tenant', tenant_id, account_id FROM activity_accounts;

CREATE TEMP TABLE activity_cases ON COMMIT DROP AS
  SELECT t.*, n, gen_random_uuid() AS work_id, gen_random_uuid() AS command_id,
    gen_random_uuid() AS workflow_id, gen_random_uuid() AS action_id, gen_random_uuid() AS computer_id,
    CASE WHEN n > cases - 4 THEN '2026-11-01 00:00:00+00'::timestamptz + (n - cases) * interval '1s'
         ELSE '2026-08-01 08:00:00+00'::timestamptz + ((n - 1)::float / cases) * interval '90 days'
    END AS at,
    (ARRAY['Reconcile closing conditions', 'Collect an outstanding exhibit', 'Verify covenant evidence',
      'Review committee packet', 'Read the current funding basis', 'Trace a portfolio variance'])[1 + n % 6] AS task
  FROM activity_tenants t CROSS JOIN LATERAL generate_series(1, cases) n;

INSERT INTO works (id, tenant_id, status, initial_channel, initial_instruction, created_by, current_owner_id, created_at, updated_at)
  SELECT work_id, tenant_id, 'completed', 'text', task || ' for ' || label || ' deal ' || n, actor_id, actor_id, at, at
  FROM activity_cases;
INSERT INTO work_events (tenant_id, work_id, seq, event_type, from_status, to_status, payload, created_at)
  SELECT tenant_id, work_id, seq, event_type, from_status, to_status,
    jsonb_build_object('summary', task, 'dealRef', label || '-' || n, 'checkedItems', n % 29 + 1),
    at + (seq / 2) * interval '100 microseconds'
  FROM activity_cases CROSS JOIN (VALUES
    (1, 'received', NULL, 'received'), (2, 'planning_started', 'received', 'planning'),
    (3, 'plan_selected', 'planning', 'ready'), (4, 'execution_started', 'ready', 'executing'),
    (5, 'execution_completed', 'executing', 'completed')
  ) AS events(seq, event_type, from_status, to_status);

INSERT INTO commands (id, tenant_id, command_type, status, requested_by, payload, created_at, updated_at)
  SELECT command_id, tenant_id, 'workflow', 'completed', actor_id::text,
    jsonb_build_object('workId', work_id, 'objective', task), at, at FROM activity_cases;
INSERT INTO workflow_runs (id, tenant_id, command_id, work_id, workflow_type, status, created_at, updated_at)
  SELECT workflow_id, tenant_id, command_id, work_id, 'diligence_read', 'completed', at, at FROM activity_cases;
INSERT INTO workflow_steps (tenant_id, workflow_run_id, step_type, sequence, status, idempotency_key,
    attempts, evidence, payload, created_at, updated_at)
  SELECT tenant_id, workflow_id, step_type, seq, CASE WHEN n % 13 = 0 THEN 'failed' ELSE 'completed' END,
    workflow_id || ':' || seq, CASE WHEN n % 11 = 0 THEN 2 ELSE 1 END,
    jsonb_build_object('sourceRef', 'deal-room/' || label || '/' || n, 'found', n % 13 <> 0),
    jsonb_build_object('objective', task, 'revision', 1 + n % 9), at, at + seq * interval '100 microseconds'
  FROM activity_cases CROSS JOIN (VALUES (1, 'resolve_source'), (2, 'read_evidence'), (3, 'check_readback')) AS steps(seq, step_type);

INSERT INTO domain_actions (id, tenant_id, action_type, work_id, initiated_by, payload, status, summary, created_at)
  SELECT action_id, tenant_id, 'record_finding', work_id, actor_id,
    jsonb_build_object('title', task, 'sourceRef', 'deal-room/' || label || '/' || n), 'completed', task, at
  FROM activity_cases WHERE n % 2 = 0;
INSERT INTO action_log (tenant_id, domain_action_id, step, output, timestamp)
  SELECT tenant_id, action_id, step, jsonb_build_object('summary', task, 'sourceRef', 'deal-room/' || label || '/' || n),
    at + seq * interval '100 microseconds'
  FROM activity_cases CROSS JOIN (VALUES (1, 'approval'), (2, 'execute'), (3, 'verify')) AS logs(seq, step)
  WHERE n % 2 = 0;

INSERT INTO computer_runs (id, tenant_id, domain_action_id, work_id, actor_id, application_account_id,
    auth_profile_id, auth_profile_ref, application, provider, status, mode, task, target, limits, created_at, updated_at, finished_at)
  SELECT computer_id, tenant_id, action_id, work_id, actor_id, account_id, profile_id, 'deal-portal-read',
    'deal-portal', 'steel', 'succeeded', 'READ_ONLY', task, jsonb_build_object('deal', label || '-' || n),
    '{"maxSteps":12,"timeoutMs":120000}', at, at, at + interval '1s'
  FROM activity_cases JOIN activity_accounts USING (tenant_id) WHERE n % 4 = 0;
INSERT INTO computer_steps (tenant_id, run_id, seq, phase, operation, status, summary, page_url, detail, created_at, completed_at)
  SELECT tenant_id, computer_id, seq, 'running', operation, 'succeeded', task,
    'https://deals.example.test/' || label || '/' || n,
    jsonb_build_object('matches', n % 11, 'recordRef', label || '-' || n, 'observed', seq = 4),
    at + seq * interval '100 microseconds', at + interval '1s'
  FROM activity_cases CROSS JOIN (VALUES (1, 'navigate'), (2, 'locate_record'), (3, 'read_fields'), (4, 'verify')) AS steps(seq, operation)
  WHERE n % 4 = 0;

INSERT INTO calls (tenant_id, direction, from_number, to_number, started_at, ended_at, ended_reason, transcript, raw, created_at)
  SELECT tenant_id, 'inbound', '+15550101111', '+15550102222', at, at + interval '2 minutes', 'completed',
    'Deal coordinator: ' || task || '. Analyst: I will verify deal ' || label || ' ' || n || ' in the evidence register.',
    jsonb_build_object('durationSeconds', 120, 'channel', 'voice'), at
  FROM activity_cases WHERE n % 4 = 0;
