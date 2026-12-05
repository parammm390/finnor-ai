# Renderer performance measurements

Before running an isolated renderer benchmark, check these failures:

- A synthetic business value, fake active agent, fake receipt or fixture source is presented as canonical business evidence.
- The harness measures a replacement component instead of the actual production component.
- A large input silently renders thousands of relationship controls, or hides a display bound without explaining it.
- The 20-block document violates the actual Canvas schema or duplicates block identities.
- A large underwriting table computes financial results in the frontend.
- Orb rendering continues on mobile, under reduced motion, or while its host is off screen.
- An isolated esbuild harness is mislabeled as the production Next.js route or its bundle size is mislabeled as production bundle impact.
- Timing starts after the expensive render, excludes long tasks, or claims a universal device performance threshold from one local Chromium run.
- A screenshot or output artifact is missing its inputs, source hashes, runtime, steps, and rerun command.

The isolated harness uses production Canvas, relationship and Orb components. All stress rows are explicitly authored, UNKNOWN, and make no business assertion. Business writes and network reads are unavailable there. The compiled authenticated route measurements and real active trace are recorded separately.

## Production route ownership and signed entry measurements

The production protocol is [route-startup-README.md](../../scripts/centropy/route-startup-README.md). Its separate quality and CPU gates reject these failures:

- A shared layout imports a renderer before deciding that the current route does not use it. `centropy:chunks:check` starts from emitted Turbopack route entries and follows eager chunk edges; the Desk and decision-brief closures must exclude World, Causal Replay, the workspace renderer, and the full capability catalogue.
- A source import search passes while a preload or speculative fetch still downloads the excluded code. Signed diagnostic requests, including the deferred tail, are checked against the same compiled graph.
- A registered chunk is described as proof that every enclosed module executed. Initialization requires positive V8 coverage of the exact mapped module factory. The complete Replay DOM is checked independently on first use.
- Splitting pages resets an unsent composer, active dictation, target-bound review, or settings form. Interaction values belong to the verified session and their exact target; canonical records still come from fresh authorized reads. Late submission or speech callbacks must not overwrite a newer draft.
- A streamed route hydrates after its outer auth provider has resolved and mistakes the availability store's closed server snapshot for an observed offline event. The reproduced baseline failure changed the server's Restoring text into Offline during hydration. The workspace now keeps the identical closed first render, then applies the existing availability and auth gates; the actual-component fixture checks resolved-owner hydration, offline withdrawal, and authorized reconnect.
- A route remount resets the model picker when local storage is unavailable or submits a different model from the one selected. The existing component fixture checks selection and focus through navigation, blocked storage, and captured Auto/explicit action payloads. It does not claim a live model-provider execution.
- A different user, role, revoked session, or incompatible Work inherits the previous route's private selection. The signed continuity suite verifies real refusal, withdrawal, authorized retry, role change, provider signout, and another ordinary form login.
- The first click looks cheaper only because its follow-up panel or background work is omitted. Reports keep first action, follow-up, complete journey, deferred tail, and the inclusive total, together with server CPU, transfer, decoded bytes, cache/preload observations, and heap.
- Tracing or precise coverage inflates one side's timing. Timed trials use the same counter/network observers; sampled profiles, coverage, screenshots, and browser traces are separate diagnostic runs.
- A failed attempt disappears, or the baseline and candidate use different outputs, fixture content, browser limits, or accessibility checks. Every offered job keeps its predeclared purpose and outcome. The comparison refuses incomplete scored trials and mismatched outputs.
- A smaller bundle or modest CPU improvement is called 100×. The comparison reports `QUALITY_PASS_100X_NOT_MET` when behavior qualifies but any entry/cache first-action median exceeds 1/100 of baseline. `--require-target=1` then fails deliberately.
- A published browser trace exposes a signed credential or a machine-specific checkout path. Publication redacts every textual archive member and scans the result; private environment files and raw trace archives remain private.

Run the graph and comparison regressions with `npm run centropy:chunks:test`. Run the graph gate against a completed production build with `CENTROPY_ROUTE_CHUNK_PROOF=1`; ordinary release source-map defaults stay unchanged. Build IDs, compiled chunk hashes, source provenance, and signed trace receipts bind each claim to its observed artifact.
