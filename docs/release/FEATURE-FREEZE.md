# Historical JARVIS P0–P4 release freeze

This freeze applied to the JARVIS four-day release candidate between P0 exit and P4 certification. Current Finnor changes follow the [product guide](../../AGENTS.md) and the [required PR workflow](../../.github/workflows/pr-verdict.yml). The original change restrictions for that candidate follow.

Allowed changes were limited to correctness, safety, testing, observability, deployment, documentation,
and launch-pack work required by the JARVIS 4-Day Production Maestro plan.

The freeze prohibited the following changes for that release candidate:

- New product features or expansion of product scope.
- Provider or framework migrations.
- New UI concepts or visual redesigns.
- Architecture rewrites.

Production deployment remains a separate owner-authorised action after P4 certification.
