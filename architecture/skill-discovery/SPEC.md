# Local method discovery · rebuild contract

## Reading rules

1. Cite each observation and distinguish deduction from unknowns.
2. Name components by their responsibility.
3. Give each entity typed fields and ownership.
4. Record inputs, outputs, access and failure for each interface.
5. Draw sequences only from observed calls.
6. Rank open questions by impact and name a closing test.
7. Keep source text, product names and marks inside the evidence folder.
8. Require the rebuild to preserve every listed invariant.
9. Keep discovery, visibility and invocation distinct.

## 01 · Boundary · Local method discovery

- **Observed · high** The user or a resource extension supplies locations. The session advertises eligible metadata and can load the full body on demand. [E-001] [E-004] [E-007] [E-017] [E-018]
- **Observed · high** The trust boundary is the instruction file. Project content can direct script execution and file changes. Review precedes project trust in the published guidance. [E-001]
- **Inferred · medium** The loader ends at formatted context or expanded user text. Execution effects and economic results need separate evidence because neither interface returns an execution receipt. [E-012] [E-013] [E-017] [E-018]

## 02 · Components · Responsibility map

- **Observed · high** Settings reader → resolve configured paths and disabled defaults. [E-004] [E-020] [E-028]
- **Observed · high** Extension bridge → merge additional paths and trigger a refresh. [E-007]
- **Observed · high** Directory walker → apply nested exclusions and resolve local files. [E-003] [E-005] [E-015]
- **Observed · high** Header reader → parse optional metadata and collect field warnings. [E-008] [E-011] [E-016] [E-023]
- **Observed · high** Identity index → suppress repeated paths and choose the first owner of a name. [E-019] [E-021]
- **Observed · high** In-memory catalog → replace current entries and diagnostics after optional override. [E-007] [E-020]
- **Observed · high** Prompt formatter → serialize visible metadata and escape five reserved characters. [E-018]
- **Observed · high** Session expander → intercept input, read the requested body and forward remaining arguments. [E-017]
- **Observed · high** Diagnostic sink → emit expansion errors to the extension runner. [E-022]

## 03 · Data · Entity catalog

- **Observed · high** Header · name and description are optional strings. Invocation opt-out is an optional boolean. Additional fields are unknown. [E-008]
- **Observed · high** Method · name, description, file path and base directory are strings. Origin is a source record. Model opt-out is boolean. [E-008] [E-016]
- **Observed · high** Source · path and source are strings. Scope is user, project or temporary. Origin is package or top level. Base and changelog paths are optional strings. [E-009]
- **Observed · high** Load result · method array and diagnostic array. Both may be empty. [E-008] [E-014]
- **Observed · high** Diagnostic · warning, error or collision plus a message string, optional path and optional conflict record. [E-010]
- **Observed · high** Conflict · resource kind, name string, winning and losing path strings and two optional source strings. [E-010]
- **Observed · high** Parsed invocation · name, location and content strings with optional trailing request. [E-013]

## 04 · Relationships · Ownership and cardinality

- **Observed · high** One load → zero or more distinct canonical paths → at most one retained method per name. [E-019] [E-021]
- **Observed · high** One retained method → one origin. One conflict → one previous winner and one rejected path. [E-008] [E-009] [E-010] [E-019]
- **Observed · high** One resource loader → one current pair of arrays. A refresh replaces these references. [E-014] [E-020]
- **Inferred · medium** Removing a location can remove its entry on the next fresh enumeration because the map is created anew. External overrides can add it back. [E-007] [E-019] [E-020]
- **Unknown · unrated** Lifetime of previously returned arrays after refresh. Trace consumers holding old references. [E-014] [E-020]

## 05 · Interfaces · Contract register

- **Observed · high** Directory import · local directory and source strings → arrays of methods and diagnostics. A missing directory yields empty arrays. Access uses process file permissions. [E-012] [E-015] [E-027] [E-043]
- **Observed · high** Batch import · working root, user root, ordered path strings and defaults flag → a load result. Unavailable explicit paths generate warnings. [E-012] [E-019] [E-023] [E-055]
- **Observed · high** Refresh and override · settings and enabled resource paths → new arrays. An optional caller transforms the load result before installation. [E-007] [E-014] [E-028]
- **Observed · high** Catalog read · no arguments → current entries and diagnostics. No pagination parameter appears in this call. [E-014]
- **Observed · high** Format · entries and one of three file-access hints → escaped index string. An empty visible set yields empty text. [E-012] [E-018] [E-047] [E-053]
- **Observed · high** Explicit command · user text and optional arguments → expanded text or original text on miss or read error. An input handler may consume the request first. [E-013] [E-017] [E-022]
- **Observed · high** Block parser · text → parsed block or null. The pattern is anchored to the entire message. [E-013]
- **Observed · high** Expansion error event · path, event kind and error string → extension runner. The input survives the failure. [E-022]
- **Inferred · medium** These contracts are process-local calls with file access. No wire authentication, query pagination or service quotas can be inferred from them. [E-003] [E-012] [E-013] [E-014] [E-027]

## 06 · Sequence · Explicit request

1. **Observed · high** User → input handlers · pass text, images, source and streaming option. [E-017]
2. **Observed · high** Input handlers → session · consumed input exits here. Otherwise return the possibly changed text. [E-017]
3. **Observed · high** Session → catalog · when expansion is enabled, find the name following the command prefix. [E-013] [E-017]
4. **Observed · high** Catalog → session · return the first matching entry. A miss preserves the original text. [E-017] [E-025]
5. **Observed · high** Session → file reader · open the recorded path and remove header metadata. [E-017]
6. **Observed · high** File reader → session · include base directory, body and trailing arguments. A read failure emits a diagnostic and preserves text. [E-017] [E-022]
7. **Observed · high** Session → template formatter → caller · return expanded text and images. [E-017]

## 07 · Sequence · System refresh

1. **Observed · high** Settings → resource resolver · reload settings for the retained trust state and resolve enabled resources. [E-020] [E-028]
2. **Observed · high** Resolver → importer · merge configured, enabled and additional locations. Supply explicit roots with implicit defaults off. [E-004] [E-014] [E-028]
3. **Observed · high** Importer → walker · a root instruction file takes precedence. Otherwise recurse into eligible children. [E-015] [E-037]
4. **Observed · high** Walker → metadata reader · parse the file, check the description and derive a fallback name. [E-016] [E-023] [E-044]
5. **Observed · high** Metadata reader → identity index · remove duplicates, record collisions, retain winners. [E-019] [E-057]
6. **Observed · high** Index → resource loader · apply any override, associate provenance and replace diagnostics. [E-007] [E-020]
7. **Observed · high** Resource loader → session → formatter · expose eligible names, descriptions and paths. [E-001] [E-006] [E-018]

## 08 · Control · State transitions

- **Observed · high** Location · configured → missing with warning, directory walk, direct file or unsupported file warning. [E-019] [E-023]
- **Observed · high** Candidate · parsed → dropped for missing description, retained with field warnings or accepted. [E-011] [E-016] [E-023] [E-024]
- **Observed · high** Entry · unique → retained. Same canonical path → skipped. Conflicting name → diagnosed and rejected. [E-019] [E-021] [E-057]
- **Observed · high** Visibility · retained → advertised or explicit-only. A hidden entry remains reachable by its command. [E-001] [E-017] [E-018] [E-052]
- **Observed · high** Invocation · intercepted → consumed, unchanged, expanded or failed with original text. [E-017] [E-022]

## 09 · Lifecycle · Catalog and body

- **Observed · high** Create · allocate empty arrays and build a fresh path set and name map per load. [E-019] [E-020]
- **Observed · high** Mutate · enrich accepted records with origin data after the optional override. [E-007]
- **Observed · high** Keep · expose current in-memory arrays to session consumers. [E-014] [E-020]
- **Observed · high** Read · reread the body from the stored location when explicitly invoked. [E-017]
- **Observed · high** Replace · an extension path update or a settings reload rebuilds the current view. [E-007] [E-020] [E-028]
- **Unknown · unrated** Physical deletion of instruction files is outside the observed read and refresh interfaces. [E-012] [E-027]

## 10 · Invariants · Admission and visibility

- **Observed · high** Keep name diagnostics separate from exclusion. The 64-character length and syntax checks can warn while retaining the entry. [E-011] [E-016] [E-023] [E-032] [E-033]
- **Observed · high** Require a nonblank description. A length above 1,024 produces a warning. [E-011] [E-016] [E-034]
- **Observed · high** Use the directory name if the metadata omits a name. An explicitly different valid name is accepted. [E-016] [E-031] [E-044]
- **Observed · high** Prefer a qualifying directory-root instruction file over nested entries. Preserve first-name precedence on collision. [E-015] [E-019] [E-037] [E-057]
- **Observed · high** Suppress opt-outs before formatting. Empty visibility emits zero index text. Escape names, descriptions and locations. [E-018] [E-047] [E-050] [E-052] [E-053]

## 11 · Failure · Consistency and concurrency

- **Observed · high** Broken link checks can skip an entry. The directory scan also has a silent exception path. A missing explicit location follows a warning path. [E-015] [E-023] [E-024]
- **Observed · high** Malformed declared metadata generates a warning and discards the entry. Unmarked files without descriptions can be silently dropped. [E-016] [E-023] [E-024] [E-039]
- **Inferred · medium** There is a potential time gap between discovery and explicit body read. The catalog keeps a path and invocation opens that path again. No change was forced in the test run. [E-008] [E-016] [E-017]
- **Unknown · unrated** Concurrent refresh ordering, symbolic-link cycles and recovery after interruption require dedicated adversarial scheduling tests. [E-015] [E-020] [E-024]

## 12 · Observability · What the tests establish

- **Observed · high** Loader diagnostics distinguish invalid metadata, missing paths and collision details. The expansion error channel includes a specific event and location. [E-010] [E-022] [E-023]
- **Observed · high** The pinned loader suite passed 28 tests. Its cases cover loading, formatting, path configuration and collision behavior. [E-029] [E-030] [E-047] [E-054] [E-057]
- **Unknown · unrated** Production alerting, latency distributions and selection quality require instrumented sessions and a labeled task set. [E-022] [E-029]

## 13 · Deployment · Process and storage

- **Observed · high** The package declares a command-line entry, library export and versioned runtime requirement of at least 22.19.0. [E-002] [E-026]
- **Observed · high** The scan and explicit expansion use synchronous local file reads. Settings reload is asynchronous. [E-007] [E-017] [E-027] [E-028]
- **Inferred · medium** This boundary can be modeled as an in-process library connected to local storage. No separate service is necessary to reproduce the observed loader tests. [E-002] [E-003] [E-027] [E-029]
- **Unknown · unrated** Host topology, network listeners, worker pools and horizontal scaling require a deployed process inventory. [E-026] [E-028]

## 14 · Rebuild · Behavioral contract

- **Inferred · medium** Rebuild an ordered file importer with root priority, exclusion rules, required descriptions, directory fallback, field warnings and a first-winner identity index. [E-011] [E-015] [E-016] [E-019] [E-023]
- **Inferred · medium** Keep explicit lookup independent of automatic visibility. Format only escaped metadata, suppress the empty envelope and read the body on demand. [E-017] [E-018] [E-047] [E-050] [E-052] [E-053]
- **Inferred · medium** Replace the snapshot after provenance and override resolution. Preserve the incoming text and emit diagnostics when expansion fails. [E-007] [E-020] [E-022]
- **Inferred · medium** Run the 28 discovery and formatting checks before evaluating decision quality separately. The test output establishes loader behavior only. [E-029] [E-030] [E-047] [E-050] [E-057]

See the [ranked gaps](unknowns.md) and [citation register](DESIGN.json).
