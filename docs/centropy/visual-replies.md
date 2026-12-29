# Interactive replies and the swarm

An investigation can show a private illustration, current bot activity, or an instruction recording. The renderer keeps these distinct so that an illustration can never serve as evidence of an action.

## From a message to a visual

1. The existing text submit route authenticates the employee and checks for an explicit Work continuation or deal turn. The [visual router](../../finnor-os/packages/orchestration/src/local-visual.ts) recognizes a standalone request. The composer menu only fills the draft.
2. The private-turn path applies its rate limit, owner binding and idempotency key. A recorded answer wins on retry. A supplied series of label/value pairs, arrow-separated steps and the built-in alphabet use no model. A swarm request stores only a marker.
3. For a new creative subject, the configured answer provider receives only the current request and the document instructions. The route checks capacity and the chosen model. No connected data, action grants, execution tools or thread history go to the generator. The model can illustrate ideas and can make mistakes.
4. A [strict, versioned schema](../../finnor-os/packages/shared-types/src/interactive-visual.ts) accepts one to six pages and up to 64 items per page within 24 KB. The private assistant turn stores the caption and validated document in the existing message snapshot. Read-time validation ignores malformed documents and business messages. A provider or validation failure leaves the turn retryable.
5. The browser renders text and predefined controls. Navigation, quiz answers, playback, rotation and sorting are local. Opening a saved reply restores the content at its initial position. The document cannot specify callbacks, URLs, code, permissions or database identifiers.

Each page has a title, a tone, a mode and items with a label and detail. Use `deck` to reveal cards, `sequence` to walk through steps with optional lanes, `compare` for numeric values and baseline deltas, `constellation` for an orbit or `quiz` with choices and a zero-based correct answer. A document can combine several modes.

## Code-driven views

In **+ → Run Python**, insert the interactive example or print a document as the only stdout text. The usual explicit submission, offline environment, credit rules and run controls apply. The view appears only for a successful program with a verified termination receipt and a valid document. Other output remains text. The original stdout is still available.

```python
import json

items = [{"label": f"Day {n}", "value": n * n, "detail": f"{n} squared"} for n in range(1, 8)]
print(json.dumps({"version": 1, "pages": [
    {"title": "Squares", "tone": "sky", "mode": "compare", "items": items}
]}))
```

## Reading live work

The swarm reads the signed-in owner's bot definitions and conversations on each visit. It joins assignments by the exact active Work ID. Conflicting or missing links are omitted. The field shows a small sample of busy groups' assignments around each bot. Focus a bot to inspect every returned assignment. Unavailable and partial projections are labeled. Filter and view changes do not reassign work.

Business invalidations refresh the projections. While visible, the field also checks active assignments every 2.5 seconds and waiting assignments every five seconds. The interval is a fallback for delayed events. A paged conversation directory can be refreshed explicitly. Activity playback follows the existing instruction stream and its polling fallback. Horizontal position is sequence order. Branches group matching action IDs and do not establish a dependency or elapsed time. Replay reads only the loaded event window and cannot execute an action.
