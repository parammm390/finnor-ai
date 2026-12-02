# Database roles for an application cutover

Identify the consuming process first. An authenticated API request, a background worker claim and a release migration have different database authority. Trace the [release preflight](../../../scripts/release/preflight-production.mjs), [worker secret references](../../../infra/deployment/production.contract.json) and the affected connection before changing a binding.

1. In an isolated staging environment, verify the application connection resolves to the intended restricted role. Check its actual `current_user`, superuser flag, RLS bypass flag and grants on the affected tables.
2. Exercise an allowed request and the corresponding denied request from a different tenant. For employee Work, also check an unrelated employee in the same tenant. Use the [existing employee visibility cases](../../tests/integration/employee-work-visibility.test.ts). A successful database login alone cannot establish isolation.
3. Check worker operations with their own role and grants. Resolve the privileged migration connection through the protected release procedure. Keep the application on its restricted binding.
4. Record the checked revision, environment, roles and results. If the new binding fails, restore the previous verified restricted binding and rerun the affected probe. An owner connection would invalidate the isolation evidence.

The [original Phase 3 procedure](https://github.com/parammm390/finnor-ai/blob/9141e76ae156e1aa854223240714a0160d2a40e5/finnor-os/docs/runbooks/role-cutover.md) records the earlier deployment topology. Current production changes follow the [guarded release workflow](../../../.github/workflows/production-release.yml).
