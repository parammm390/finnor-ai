# Interactive replies and the swarm

An investigation can show a private illustration, current bot activity, or an instruction recording. The renderer keeps these distinct so that an illustration can never serve as evidence of an action.

## From a message to a visual

1. The existing text submit route authenticates the employee and checks for an explicit Work continuation or deal turn. The [visual router](../../finnor-os/packages/orchestration/src/local-visual.ts) recognizes a standalone request, including a visual instruction inside a longer question. A sensitivity question such as “How does changing the length of a pendulum affect its period?” can also qualify. Routing recognizes a limited set of English phrases. The composer menu only fills the draft.
2. The private-turn path checks capacity, rate limits, owner binding and idempotency. A saved answer wins on retry. An exact swarm request stores only a marker. Bare label/value pairs and literal arrow-separated steps after `Visualize` use the supplied data. Use `/visual` to request a new interpretation of a series.
3. For a new creative request, including the playful alphabet shortcut, the [generator](../../finnor-os/packages/orchestration/src/visual-turn.ts) sends the current instruction, fresh variation seed and runtime specification to the configured text answer model. The model writes the artwork, interaction logic and content together. It receives no connected data, tools or conversation history. Fresh calls can yield similar results.
4. The [version 2 schema](../../finnor-os/packages/shared-types/src/interactive-visual.ts) bounds the title, description, optional background, up to 64 items and JavaScript function body to 24 KB total. The server checks syntax without invoking the function. For an otherwise valid response with a syntax error or known unsupported browser calls, it can ask the same model once for replacement code within the original 30-second budget. That call receives the original prompt, variation and item count. The original validated content stays intact. A failed generation leaves the turn retryable. The private assistant message stores the validated document. Business messages and user posts cannot start a visual program.
5. Opening the reply starts its saved program from the beginning. Interactions are local. The host never runs generated source as page JavaScript. The [visual worker](../../src/components/centropy/thread/visual.worker.ts) interprets the untrusted program inside a QuickJS WebAssembly VM with no host bindings. It receives only its own payload, canvas dimensions, animation timing and local input. The program has no access to the DOM, network, credentials, agent tools or storage.

## Runtime

The program executes once per event. It receives event `e`, persistent local state `s`, optional `items`, and drawing and interaction functions. Each call returns a new frame. The model can implement arbitrary local state transitions, pointer hit testing, motion and layout. The host accepts bounded rectangles, polygons, lines, arcs, circles, text, native control descriptions, readouts, plain text and a request for another frame. Letter and arrow keys are sent only while the canvas has focus.

A generated reply can lead with a short answer, draw a custom experiment and continue the explanation underneath it. The model decides which controls to include and writes the relationship between them. Each render reads the same inputs to draw, compute and explain. Changing a control makes no model request.

- `e.select(id, label, choices, initialIndex)` returns the current index and creates a native menu.
- `e.range(id, label, min, max, initial, step, unit)` returns the current number and creates a native slider. The worker retains both kinds of input by ID until restart or remount. Older event-driven buttons and sliders still work.
- `e.polygon(points, color)` fills a shape with 3 to 128 pairs of pixel coordinates.
- `e.metric(label, value, detail)` renders a value with optional context. Up to six readouts share a row that wraps at narrow widths.
- `e.explain(text)` adds plain paragraphs after the controls, up to 2,400 characters in total. The model should identify illustrative assumptions. The runtime checks the shape of an answer and cannot certify a model's calculations.

The VM has an 8 MiB allocation limit, a 256 KiB stack and a per-call interrupt. The browser terminates a stuck worker independently. The [host](../../src/components/centropy/thread/visual-runtime.ts) queues discrete input, combines pending moves and pauses animation when hidden or offscreen. Reduced motion disables automatic ticks. A program may fail to run, be inaccurate or produce an incomplete visual. The reader can restart the same program or submit a new request. If a program fails at runtime with at least two validated items, the error offers an optional standard reader for those items. It never substitutes sample content. No illustration is a receipt of completed work.

## Saved version 1 documents and Python

Version 1 remains readable for previous replies, literal series and verified Python output. This format accepts data only. Each page has a title, a tone, a mode and items with a label and detail. Use `deck` to reveal cards, `sequence` to walk through steps with optional lanes, `compare` for numeric values and baseline deltas, `constellation` for an orbit or `quiz` with choices and a zero-based correct answer. A document can combine several modes.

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
