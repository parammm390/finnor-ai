# M-17 public evaluation

Run the offline suite from the repository root with Python 3.10 or newer.
It uses only the standard library and synthetic fixtures.

```sh
python3 scope-evidence/m17/test_public.py -v
```

The [protocol](protocol.md) fixes the case, roster and rules before scoring.
The checker enumerates placements. A second implementation enumerates every
hourly sequence, including idle hours, and compares the complete set of winners.
Extending only the shift or only the deadline leaves the best schedule at
$159,000. Together they allow $247,000. These are illustrative schedule values.

For a detailed trace, run these commands from this directory.

```sh
python3 oracle.py inputs/clean.json
python3 challenge.py
```

Use `python3 oracle.py -` to read a candidate on standard input.
The [example](inputs/clean.json) shows the required fields. Exit 0 means the
candidate passed, 1 indicates a rule violation and 2 indicates malformed or
unreadable input. Each challenge compares the exact outcome and location.
A timely count of two out of three passes because the missing report stays
in the cohort. Removing it from the denominator fails.

This exercise cannot establish live scheduler behavior, permissions, financial
impact or release readiness. The repository's PR workflow does not run this
standalone Python suite automatically.
