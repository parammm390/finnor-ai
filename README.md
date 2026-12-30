# Centropy

Centropy is FINNOR's **Private Equity decision and execution infrastructure**. It connects canonical deal truth, underwriting lineage, IC governance, work planning and execution, evidence and receipts, and a governed AI workforce. The institutional workspace serves the owner, and the employee desk serves people handling individual assignments.

Choose the entry point for the person doing the work.

| Person and task | Entry point | What opens |
| --- | --- | --- |
| Owner investigating a deal | `/centropy` | Thread, composer and persisted Canvas. WORLD opens Company Brain, Digital Twin, Work and workforce inspection in context. |
| Owner starting or resuming bot work | `/centropy/bots` | Interactive swarm, private bots, conversations, assignments and mission review for a selected deal. |
| Owner reviewing running work and decisions | `/centropy?view=work` | Active Work, attention, workflow recovery and artifact creation. |
| Employee picking up assigned work | `/centropy/desk` | The employee's scoped Work list, with links to individual briefs. |
| Employee returning to a brief | `/centropy/desk/work?workId=<uuid>` | The current brief and affected review for an accessible Work record. A direct link still requires server-side visibility. |
| Workforce participant inspecting their contracts | `/centropy/workforce` | The participant workspace under that person's current authority. |
| Person signing in | `/centropy/login` | The sign-in flow for the configured identity provider. |

**Follow work in motion.** In Bots, drag the center to gather the swarm, release to regroup, or choose a bot to see its assignments. The small shapes are specialists attached to visible conversations. Select one to open the exact Work. In an investigation, expand Activity to scrub the recorded instruction events or return to the latest event. Playback only changes the view.

**Create an interactive reply.** In a blank composer, open **+ → Create a visual**. Try `Visualize my bots`, `Visualize Draft → Review → Sign`, `Visualize A to Z in a very funny way` or `/visual make a quiz about the water cycle`. The last example uses the configured answer model. The [visual reply contract](docs/centropy/visual-replies.md) describes how a private reply persists, how the swarm refreshes, and how to produce the same visuals with Python.

The route pages own these renderers. The shared [host](src/components/centropy/shell/CentropyHost.tsx) keeps drafts and focus across [workspace routes](docs/centropy/route-renderer-boundaries.md). The [product guide](AGENTS.md) explains which employee problems to solve, when to use durable AI work and how Finnor intends to measure additional profit.

The former `/centropy/deals`, `/centropy/work` and `/centropy/agents` URLs redirect into the workspace. They are retained entry links, not separate primary surfaces.

The Company Brain and Semantic Activity Theater are deterministic read projections over the existing P1–P7 system. They do not introduce another database, graph, event store, truth layer, authority system, action system, or agent system. Relationships and causes are rendered only when persisted source structure supports them.

## Saved bots

The four responsibilities are templates. Owners can create several bots from any one of them. A bot has its own name, instructions, appearance and conversation history. For example, a closing checklist and a diligence follow-up can both use Custom mission and still keep separate drafts, checks and Work links. Older conversations remain under their original template. Archiving hides a bot from the active gallery and preserves its conversations.

Message opens editable instructions. Set up mission opens a Deal review with Shadow selected. Saving a bot never grants authority, starts a run or changes a worker profile. The assignment map follows visible conversations to their active Work IDs and the specialists assigned to that Work. Ambiguous links are omitted.

Roll out migration 0237 before the matching API and web application. New conversations reference the saved revision. Existing threads need no backfill.

## Product invariants

- Tenant identity comes from authenticated context, never a client-provided tenant ID.
- Facts expose source references, as-of time, and `KNOWN`, `UNKNOWN`, `STALE`, or `CONFLICTING` state.
- Every rendered Brain object and semantic activity item has an exact typed inspection target.
- Surface visibility never grants mutation permission.
- Candidate actions still cross the existing Policy, Authority, BusinessEffect, receipt, and proof boundaries.
- AI workers receive bounded Work assignments; they do not receive investment authority.
- Production Private Equity authority is gated on verified legacy-product retirement and consistent runtime truth.

## Repository map

| Area | Location |
|---|---|
| Public PE product and information architecture | `src/components/marketing/`, `src/components/resources/` |
| Public metadata and structured data | `src/app/layout.tsx`, `src/app/manifest.ts`, `src/config/site.ts` |
| Investigation workspace | `src/components/centropy/shell/`, `src/components/centropy/thread/`, `src/components/centropy/canvas/`, `src/components/centropy/world/` |
| Generated Workspace V3 browser contract | `src/components/centropy/lib/workspace-config.generated.ts` |
| Centropy API proxy boundary | `src/app/api/centropy/[...path]/route.ts` |
| Canonical execution platform | `finnor-os/` |
| Upgrade audit and Golden Flow evidence | `docs/centropy/`, `docs/release/` |
| Production release contract | `infra/deployment/production.contract.json` |

## Local development

Use Node.js 22.x and npm. CI pins 22.22.3. Install the root and backend dependencies in their respective directories when working across both.

```bash
npm ci
npm run dev
```

For Supabase sign-in, configure the public Supabase values. For a WorkOS installation, configure the frontend and API for the same provider and approved identity binding. See the [WorkOS configuration](docs/auth/workos-signin.md). The server proxy uses `FINNOR_OS_API_URL`, falling back to `NEXT_PUBLIC_OS_API_URL`. Secrets remain server-side. See `.env.example` for the current environment contract.

Select the existing check for the boundary you changed. The following commands cover the generated workspace, API manifest, forms, TypeScript and browser respectively.

```bash
npm run workspace:check
npm run centropy:manifest:check
npm run centropy:forms:check
npx tsc --noEmit
node scripts/centropy/run-local-e2e.mjs e2e/centropy-browser-sweep.spec.ts --workers=1
```

## Production

The [production release workflow](.github/workflows/production-release.yml) selects one of two mutually exclusive routes. The Virginia EC2 route stages the root standalone frontend and activates certified web and runtime artifacts through the protected production environment. The Vercel/Fargate route requires explicit `FINNOR_LEGACY_DEPLOY_ENABLED`. The topology fields in [production inputs](infra/deployment/production.contract.json) still describe that legacy route; they do not say what is serving traffic.

For a delivery claim, inspect the `observed-delivery` receipt from the exact revision's production delivery job. The workflow selects either Virginia EC2 activation or the explicitly enabled legacy route (`FINNOR_LEGACY_DEPLOY_ENABLED`); staging or activation success alone does not prove delivery. Final Phase 8 activation must use the existing privileged retirement protocol and must not bypass blockers with application-side updates.

The [system contract map](docs/release/system-contract-map.md) lists owners, release gates and historical proof. Verify it with `npm run system:contracts:check`.

Current contract `frontend`: `.`.

Current contract `production-selection`: `.github/workflows/production-release.yml`.

Current contract `production-inputs`: `infra/deployment/production.contract.json`.

Current contract `source-checks`: `.github/workflows/source-checks.yml`.

## UI credits

The counter and liquid orb adapt [Rare UI](https://rareui.com), copyright 2026 Swami Malode. Additional pattern credits and license conditions are recorded in [Third-party notices](THIRD_PARTY_NOTICES.md).
