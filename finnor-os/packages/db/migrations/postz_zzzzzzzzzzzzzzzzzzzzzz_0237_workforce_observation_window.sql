-- Routing takes the latest 2,000 observations across the whole tenant before
-- narrowing by capability and revision. The slice index cannot serve that order.
CREATE INDEX learning_observations_tenant_recent_idx
  ON finnor_os.learning_observations (tenant_id, occurred_at DESC, id DESC);
