-- Same scheduling envelope as the other Mantle routes. Keep any operator
-- overrides, including disabled routes, and retain the global and tenant caps.
INSERT INTO finnor_os.compute_resource_policies
  (resource_key, capacity, per_tenant_capacity, interactive_reserve, lease_seconds, source)
VALUES
  ('model-provider:mantle-glm-5', 2, 1, 1, 120, 'engineering-default:mantle; not an AWS quota'),
  ('model-provider:mantle-kimi-k2-5', 2, 1, 1, 120, 'engineering-default:mantle; not an AWS quota'),
  ('model-provider:mantle-minimax-m2-5', 2, 1, 1, 120, 'engineering-default:mantle; not an AWS quota'),
  ('model:mantle-glm-5:zai.glm-5', 2, 1, 1, 120, 'engineering-default:mantle; not an AWS quota'),
  ('model:mantle-kimi-k2-5:moonshotai.kimi-k2.5', 2, 1, 1, 120, 'engineering-default:mantle; not an AWS quota'),
  ('model:mantle-minimax-m2-5:minimax.minimax-m2.5', 2, 1, 1, 120, 'engineering-default:mantle; not an AWS quota')
ON CONFLICT (resource_key) DO NOTHING;
