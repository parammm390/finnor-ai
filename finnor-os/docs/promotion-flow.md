# Production promotion

Use the [deployment contract](../../infra/deployment/production.contract.json) to identify production targets and the [release workflow](../../.github/workflows/production-release.yml) to establish what happened to a revision.

| Claim | Evidence to inspect |
| --- | --- |
| A merged revision passed its release prerequisites | The selected release profile, the prerequisite job results and post-merge certification for that SHA. |
| The revision deployed | The deploy job ran for that SHA. It is gated on `FINNOR_LEGACY_DEPLOY_ENABLED`. A skipped job leaves deployment unverified. |
| The running components agree | The workflow's cross-runtime release and migration parity check. The contract names the Vercel frontend, API and two supplier canaries, four AWS compute classes, and the required PostgreSQL migration head. The interactive class hosts orchestration. |
| Private-equity product authority is ready | The final product-authority readiness check, including the legacy retirement state. A completed build or a healthy frontend establishes a narrower result. |

The workflow resolves the contracted targets and authenticates to AWS with GitHub OIDC. Deployment includes the database migration, Vercel releases and the ECS compute plane. Inspect the first failed or skipped required step before describing a partial release. Staging has its [own environment boundary](staging-setup.md).
