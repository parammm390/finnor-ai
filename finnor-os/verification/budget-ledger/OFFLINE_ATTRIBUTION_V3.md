# Offline admission CTE audit v3

The executed workload and all nine frozen replay files remain unchanged. This
version is a separate postprocessor; v2 and every prior raw or derived result
remain available under their original names.

The combined first-admission statement starts with `WITH`, reads current policy
and completed usage, conditionally inserts the invocation owner and physical
attempt, then returns the policy decision and reserved ID. All of that work
happens before provider entry and belongs to admission. The frozen recorder's
table-reference rule labels a non-leading-INSERT attempt statement as
settlement, so using that raw category would undercount admission.

`offline-attribution-v3.py` retains v2's INSERT-target and buffer attribution
rules. It additionally recognizes the actual ordered `policy`, `eligible`,
`invocation`, and `attempt` CTE structure. The first two bodies must be reads,
the last two must insert into the exact `finnor_os.llm_invocation_runs` and
`finnor_os.llm_usage_attempts` relations, and the outer statement must be a
readback. Comments and literal contents cannot supply operation tokens. Other
write operations, other schemas, read-only references, multiple statements and
unknown shapes do not match. This is a deliberately narrow structural recognizer,
not a general SQL parser. An unrecognized receipt bearing the actual prepared
name `llm-first-admission-v1` aborts the audit instead of silently excluding work.

The entire combined statement counts as admission, including work on a refusal
that inserts no attempt. Its complete transaction envelope also counts:
`BEGIN`, deadline-aware statement timeout, prepared tenant/user/plan context,
verification and `COMMIT` or `ROLLBACK`. No cost is moved to settlement to obtain
a performance result.

Every modified receipt keeps all non-category fields unchanged. The audit
records actual write targets, original and derived line hashes, all transaction
allocation changes and before/after phase totals. Total CPU, queries, statistics
samples, accounting counts and complete debit CSV bytes must remain equal.
Mixed and unmatched buffer shapes stay explicit. Both compared builds must use
the exact same v3 analyzer hash; a v2 result cannot be compared to a v3 result.

The finite suite reads the concrete prepared SQL from production source and
records its source/SQL hashes. It repeats the v2 counterexamples and adds real
CTE, misleading-reference, other-schema, late-settlement, unknown-shape and
complete-transaction conservation cases. It uses no database or provider calls.

```sh
python3 verification/budget-ledger/test-offline-attribution-v3.py
python3 verification/budget-ledger/offline-attribution-v3.py RAW_DIRECTORY NEW_OUTPUT_DIRECTORY
```

Raw input must first pass the unchanged frozen accounting reconciler. The output
directory must be new. Superseded source warnings remain attached. Accurate
attribution does not turn a failed CPU target into a passing result.
