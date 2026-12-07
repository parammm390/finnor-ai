INSERT INTO finnor_os.compute_resource_policies
  (resource_key, capacity, per_tenant_capacity, interactive_reserve, lease_seconds, source)
VALUES
  ('model-provider:mantle-deepseek', 2, 1, 1, 120, 'engineering-default:mantle; not an AWS quota'),
  ('model-provider:mantle-openai-oss', 2, 1, 1, 120, 'engineering-default:mantle; not an AWS quota'),
  ('model-provider:mantle-qwen', 2, 1, 1, 120, 'engineering-default:mantle; not an AWS quota'),
  ('model:mantle-deepseek:deepseek.v3.2', 2, 1, 1, 120, 'engineering-default:mantle; not an AWS quota'),
  ('model:mantle-openai-oss:openai.gpt-oss-120b', 2, 1, 1, 120, 'engineering-default:mantle; not an AWS quota'),
  ('model:mantle-qwen:qwen.qwen3-32b', 2, 1, 1, 120, 'engineering-default:mantle; not an AWS quota')
ON CONFLICT (resource_key) DO NOTHING;
