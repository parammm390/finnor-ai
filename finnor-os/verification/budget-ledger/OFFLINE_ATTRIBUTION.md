# Offline measurement correction v2

The nine executed replay files and frozen workload remain unchanged. This
postprocessor preserves the original raw streams and original reconciliation
outputs, and writes new outputs into a separate directory.

The original profiler classified an `INSERT INTO llm_calls ... SELECT ... FROM
llm_usage_attempts` as admission because it tested the referenced attempt table
before the insert target. This statement records the selected completion after
the provider returns. It belongs to settlement. Its misclassification also made
the enclosing accounting transaction look mixed, leaving transaction setup and
commit outside settlement.

`offline-attribution-v2.py` changes only the category field of affected derived
receipts, according to the actual INSERT target. All other original receipt
fields retain identical values. It runs the unchanged frozen reconciler on that
derived stream, so the complete accounting transaction receives the same
allocation rule as every other settlement transaction. The audit records each
changed receipt and context allocation, both stream hashes, both analyzer hashes,
and before/after CPU totals. Total CPU, query counts, statistics samples,
accounting counts and the complete debit CSV must remain equal.

PostgreSQL's `pg_stat_statements` query text omits the recorder comments. The
original tag lookup therefore left buffer entries unmatched. The offline audit
matches conservative lexical SQL shapes: it ignores comments, whitespace,
parameter numbering and scalar literal values while preserving identifiers,
operators and token order. A shape is attributed only when all matching receipts
have one final accounting category. Shared shapes remain mixed; missing shapes
remain unmatched. This does not establish SQL equivalence generally or per-role
receipt-count equality. Every top-level buffer entry is counted exactly once,
and all phase totals are conserved.

Run from `finnor-os`:

```sh
PYTHONDONTWRITEBYTECODE=1 python3 verification/budget-ledger/test-offline-attribution-v2.py
python3 verification/budget-ledger/offline-attribution-v2.py RAW_DIRECTORY NEW_OUTPUT_DIRECTORY
```

The raw directory must already have passed the frozen independent accounting
reconciliation. It can contain verified gzip streams. The postprocessor rejects
an existing output directory and a changed frozen reconciler for a full replay.
It carries forward any pre-correction source warning: an accurately measured
superseded implementation does not qualify the final implementation.
