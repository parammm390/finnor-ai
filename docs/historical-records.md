# Replay and historical records

## Project Z replay

Run this from the repository root before using the Project Z controller.

```sh
python3 scripts/project-z/restore-replay-pack.py
```

The command fetches missing revisions from `origin`, restores the six phase prompts, rebuilds the two role prompts, and runs both sealed pack checks. It preserves local edits and reports a mismatch if a prompt differs from the seal. The original [Project Z execution pack](../scope-z/locks/execution-pack.json) records the expected files and digests.

## Archived records

The original files are available at the [archived revision](https://github.com/parammm390/finnor-ai/tree/1730a3417a735fb6451a03b77426e2b915e3072e). Open an individual file there to follow its original links and read its historical context.

| Records | Archived location |
| --- | --- |
| Legacy phase tracking and JARVIS planning | [Phase status](https://github.com/parammm390/finnor-ai/blob/1730a3417a735fb6451a03b77426e2b915e3072e/finnor-os/docs/phase-status.md), [phases 7–9](https://github.com/parammm390/finnor-ai/blob/1730a3417a735fb6451a03b77426e2b915e3072e/finnor-os/docs/jarvis-99-phase-7-9-execution-plan.md), [phases 10–16](https://github.com/parammm390/finnor-ai/blob/1730a3417a735fb6451a03b77426e2b915e3072e/finnor-os/docs/jarvis-99-phase-10-16-execution-plan.md) |
| Release discovery and test runs | [Release evidence](https://github.com/parammm390/finnor-ai/tree/1730a3417a735fb6451a03b77426e2b915e3072e/docs/release/evidence) |
| Earlier release reports and runtime audits | [Release reports](https://github.com/parammm390/finnor-ai/tree/1730a3417a735fb6451a03b77426e2b915e3072e/docs/release), [backend docs](https://github.com/parammm390/finnor-ai/tree/1730a3417a735fb6451a03b77426e2b915e3072e/finnor-os/docs) |
| Centropy historical certification | [Certification ledger](https://github.com/parammm390/finnor-ai/blob/1730a3417a735fb6451a03b77426e2b915e3072e/docs/centropy/historical-certification-ledger.md) |
| Earlier phase and handoff evidence | [Original phase directories](https://github.com/parammm390/finnor-ai/tree/1730a3417a735fb6451a03b77426e2b915e3072e) |
