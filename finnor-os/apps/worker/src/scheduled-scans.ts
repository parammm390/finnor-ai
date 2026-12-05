import type { ScheduledScan } from "./scheduler";

// The proactive pillar: every entry here is a real, gated-or-findings-recorded scan,
// never an unattended mutation. Intervals are the MINIMUM gap between runs, not a
// promise of exact timing — the scheduler ticks every 15 min and only actually
// enqueues once a scan's window has rolled over (see scheduler.ts's dateBucket()).
export const ACTIVE_SCHEDULED_SCANS: ScheduledScan[] = [
  { type: "recover_objectives", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "recover_computer_tasks", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_approval_expiry", intervalHours: 1, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_reliability_alerts", intervalHours: 1, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_integration_health", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_connection_health", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
  // The 15-minute tick only discovers scopes whose explicit per-scope recovery
  // cadence is due; actual Graph work remains bounded, leased queue work.
  { type: "sync_sources", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
  { type: "maintain_integration_subscriptions", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_watchdog", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_dlq_triage", intervalHours: 1, payload: (tenantId) => ({ tenantId }) },
  { type: "learning_digest", intervalHours: 24, payload: (tenantId) => ({ tenantId }) },
  { type: "purge_retention", intervalHours: 24, payload: (tenantId) => ({ tenantId }) },
  { type: "daily_scorecard", intervalHours: 24, payload: (tenantId) => ({ tenantId }) },
  { type: "project_read_models", intervalHours: 1, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_epistemic_freshness_v2", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
  { type: "recover_epistemic_changes_v2", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "refresh_epistemic_graph_v2", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
];
