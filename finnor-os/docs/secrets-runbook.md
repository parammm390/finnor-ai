# Secrets Runbook — moving to AWS Secrets Manager

## Phase 2 tenant credential boundary (authoritative)

`FINNOR_SECRET_IDS` and `ensureSecretsLoaded()` remain for process-wide infrastructure
secrets such as the database, Supabase Auth, Redis, LLMs, and observability. Customer
provider accounts must not use that process-global loader.

For QuickBooks, Vapi, Stripe, DocuSign, GHL, tenant-specific Resend, Meta Ads, and
Google Ads, create one JSON secret per tenant/provider under:

```
finnor/tenants/<tenant-uuid>/<provider>
```

Store only this contract on that tenant's existing `tenant_integrations` row:

```json
{
  "credentialProvider": "aws-secrets-manager",
  "credentialRef": "finnor/tenants/<tenant-uuid>/stripe",
  "credentialVersion": "stage:AWSCURRENT",
  "credentialMetadata": {}
}
```

`credentialVersion` accepts `stage:<stage>`, `id:<version-id>`, or an unprefixed AWS
stage for backward compatibility. Runtime resolution re-reads the tenant integration,
requires the reference to be inside that tenant's namespace, validates a
provider-specific JSON shape, and returns an immutable credential context. Cache and
single-flight keys contain tenant, provider, reference, and version; rotation therefore
cannot reuse another tenant's entry or an old explicitly-versioned entry. The default
cache is 60 seconds and is capped at five minutes.

Normal application tables reject secret-shaped keys in integration `config` and
`credential_metadata`. Provider response bodies and credential values must never be
copied into health errors, logs, receipts, or evidence.

Legacy provider env vars are disabled by default. During migration, list only the
specific existing tenant ids allowed to use them in
`FINNOR_LEGACY_CREDENTIAL_TENANT_IDS`; the tenant must also have the matching provider
binding/reference. An invalid or cross-tenant reference never falls through to env.
Remove each tenant from the allowlist after its secret reference is live.

Shared system credentials require a separate explicit allowlist in
`FINNOR_SYSTEM_CREDENTIAL_PROVIDERS`. The intended current value is `resend` for
Finnor-owned notifications. Do not add customer-account providers to that list.

## Process-wide credentials

The [loader](../packages/security/src/secrets.ts) reads infrastructure references from `FINNOR_SECRET_IDS` when `SECRETS_PROVIDER=aws-secrets-manager`. The map must contain entries. An unreadable reference or a missing value fails initialization. In production the environment provider is refused by default. Setting `ALLOW_PLAINTEXT_ENV_SECRETS=1` explicitly opts into the emergency override. Ordinary rollout and rollback use managed references.

Use the [production contract](../../infra/deployment/production.contract.json) for compute classes, AWS roles and worker secret references. The frontend and API have distinct Vercel environments. The [release workflow](../../.github/workflows/production-release.yml) owns protected configuration and deployment. The [credential ledger](../../JARVIS-CREDENTIALS-LEDGER.md) identifies the corresponding surfaces.

## Verify a rotation

1. Identify the environment, consuming service, and tenant or infrastructure reference being rotated. Rehearse against an isolated credential in staging.
2. For tenant integrations, update the intended provider reference or version. For a process-wide change, update the managed reference for its consuming service and follow that service's release procedure.
3. Check the consuming operation with an authorized no-effect probe where supported. Record the environment, consumer, time, reference version and result. Retain secrets in their managed store.
4. If verification fails, restore the prior authorized reference and repeat the probe. Revoke prior credentials after all intended consumers verify the replacement. Use separate credentials for staging and production.

The [earlier migration runbook](https://github.com/parammm390/finnor-ai/blob/9141e76ae156e1aa854223240714a0160d2a40e5/finnor-os/docs/secrets-runbook.md) records the former platform cutover.
