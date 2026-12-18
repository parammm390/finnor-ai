# Centropy route renderer ownership

The shared Centropy layout owns authentication, the existing verified private
request scope, and a small interaction store. Pages own their renderers. A Desk
visit therefore has no eager import path through `CentropyWorkspace` into World
or Causal Replay.

## Ownership

| Boundary | Owner | What it loads |
| --- | --- | --- |
| Every Centropy route | `layout.tsx`, `CentropyHost.tsx` | Existing auth provider, base palette/reset/focus styles, private scope, input and selection continuity |
| Home | `HomeWorkspace.tsx` | Home canvas; artifact controls at their existing selection boundary |
| Investigation | `InvestigationWorkspace.tsx` | Investigation document and answer canvas; the complete existing Causal Replay panel when a replay is selected |
| World | `WorldWorkspace.tsx` | World explorer; selected Work, service invitation, and confidential controls at their interaction boundaries |
| Desk and decision brief | Existing Desk pages | Their own employee-work renderers; no workspace canvas renderer |
| Legacy Deal link | Existing redirect pages | Existing URL conversion, followed by the World page's renderer |

`CentropyHost` has no runtime renderer imports. It consumes the route children
so the server page's redirects and `notFound` decisions still execute. The
workspace pages pass a renderer through the type-only
`workspace-canvas-contract.ts` contract. The controller continues to own its
existing thread/actions and canonical read lifecycle.

The workspace's first server and client render remains the existing closed
Restoring status. After hydration, the current login and workspace availability
determine what appears. This prevents an outer auth update from changing
the text while a streamed route is still hydrating. An unavailable workspace
still withdraws private content and requires fresh authorized reads.

`InvestigationWorkspace` imports Causal Replay with `React.lazy`. The selected
replay Work ID, including a direct `replayWorkId` URL, resolves the original
`CausalReplayPanel` and its validator. There is no alternate reduced panel.
The graph proof compares the complete panel's source hash with the baseline.

The common API client and business invalidation code use generated compact
browser metadata instead of importing the full capability catalogue. The same
catalogue generator owns both outputs. Differential checks cover all generated
HTTP routes and planner human-action flags; the server catalogue and authority
decisions retain their existing owners. Controls that need the full catalogue
can still load it at their own interaction boundary.

## State that survives a page boundary

Moving a renderer out of the layout makes route changes real component
unmounts. The interaction store exists to preserve inputs that the previous
persistent workspace retained. It carries plain immutable input snapshots,
selection identities, focus/caret targets, pending-operation identities, and
numeric completion notifications. It does not cache fetched Work, projection,
authority, or other canonical response objects.

The host stores unsent text, its channel and request identity by conversation.
The interaction store retains model selection, focus, pending effect reviews,
prepared Settings forms, and recovery and assignment inputs. The URL owns
the current view and selected Work. A conflicting replay link cannot show
a remembered selection from an unrelated Work.

The model picker keeps its upstream browser preference storage and action
payload behavior. Its active value also survives route remounts when browser
storage is unavailable, and the existing generic focus contract restores the
picker after browser back/forward. An explicit model is captured when the
instruction is submitted; Auto continues to omit the override.

Conversation drafts can survive a token rotation for the same verified login.
A logout, loss of availability, change of principal or new login clears them.
Review inputs and operation locks use the narrower credential scope. Current
permissions and private data are read again on each route. Recording stays
with the active composer and is stopped when that composer leaves.

### Completion after navigation

An outstanding request must not clear a newer input after its initiating
component has unmounted. Submission completion checks the identity of the submitted draft. A later
edit survives acceptance, including when a new conversation is created. Other controls use the exact immutable input
record and pending-operation token that initiated the request.

Pending-operation locks remain associated with their exact target through
A-to-B-to-A navigation. A settlement releases its own lock and advances a
numeric notification. The currently mounted owner rereads canonical Work,
queue, workforce, or preferences as appropriate. An old callback cannot install
its response into the current route, retire a new review, or clear a newer note.
Queue and workforce admission also check the current read generation while
that reread is pending.

The actual-component browser fixture tests a PendingEffects completion after a
route remount, including exactly one fresh Work read and one fresh queue read,
the retired old action, and the preserved new note/acknowledgement. Those are
component tests with synthetic responses. They do not claim a live governed
effect was executed by the signed Atlas fixture.

## Compiled and browser proof

Run the production build with `CENTROPY_ROUTE_CHUNK_PROOF=1`, then:

```sh
npm run centropy:chunks:test
npm run centropy:chunks:check
```

The flag enables diagnostic browser source maps. Normal release defaults keep
them off. Both performance comparison arms use the same build setting; the
timed browser does not request the maps.

The guard begins with the emitted route manifests and follows eager compiled
module edges. Async boundaries remain distinct. Source membership requires
mapped emitted code, not just an unused `sources[]` entry in a source map.
Pure JSON factories are matched to their exact source bytes. The guard fails
if a Desk entry reaches World, Replay, the workspace controller, or the full
capability catalogue. Investigation's initial graph excludes World and Replay.

Separate signed diagnostic journeys contribute every observed script request,
including preload, speculative, and deferred requests. Positive coverage over
the exact emitted outer module factory establishes initialization; downloading
or evaluating a chunk does not prove every registered module executed. Each
runtime report must match the compiled build ID. The first Replay open also
checks the full panel's sections, counts, edges, controls, and URL against
independent canonical readbacks.

See [the measurement protocol](../../scripts/centropy/route-startup-README.md)
for browser limits, authored fixture scope, signed session checks, alternating
cold/warm comparisons, byte/heap/server accounting, diagnostic overhead, and
trace publication. The 100× renderer CPU target is a separate measured gate;
neither the route split nor the chunk byte reduction establishes it.
