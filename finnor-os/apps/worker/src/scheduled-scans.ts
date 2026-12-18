import type { ScheduledScan } from "./scheduler";

// Scan handlers retain their normal queue and authority checks. The trigger
// identifies which durable deadlines also receive the faster indexed poll.
export const ACTIVE_SCHEDULED_SCANS: ScheduledScan[] = [
  { type: "recover_standing_settlement", trigger: "deadline", intervalHours: 1 / 6, payload: tenantId => ({ tenantId }) },
  { type: "recover_objectives", trigger: "deadline", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "recover_computer_tasks", trigger: "state", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_approval_expiry", trigger: "deadline", intervalHours: 1, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_reliability_alerts", trigger: "periodic", intervalHours: 1, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_integration_health", trigger: "configured-periodic", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_connection_health", trigger: "configured-periodic", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
  // The 15-minute tick only discovers scopes whose explicit per-scope recovery
  // cadence is due; actual Graph work remains bounded, leased queue work.
  { type: "sync_sources", trigger: "configured-periodic", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
  { type: "maintain_integration_subscriptions", trigger: "state", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_watchdog", trigger: "state", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_dlq_triage", trigger: "state", intervalHours: 1, payload: (tenantId) => ({ tenantId }) },
  { type: "learning_digest", trigger: "periodic", intervalHours: 24, payload: (tenantId) => ({ tenantId }) },
  { type: "purge_retention", trigger: "periodic", intervalHours: 24, payload: (tenantId) => ({ tenantId }) },
  { type: "daily_scorecard", trigger: "periodic", intervalHours: 24, payload: (tenantId) => ({ tenantId }) },
  { type: "project_read_models", trigger: "periodic", intervalHours: 1, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_epistemic_freshness_v2", trigger: "deadline", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
  { type: "recover_epistemic_changes_v2", trigger: "state", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "refresh_epistemic_graph_v2", trigger: "state", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
]
