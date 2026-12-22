# Owner operations and deal comparison

A person can follow a watch from Work to the selected deal, compare records and activity for up to five deals, and check the source evidence again before acting. Removing a comparison changes the visible selection. It does not cancel a watch. Returning to the original Work shows its persisted objective and next check.

The earlier capability inventory at `8bfdbdf58` reported 114 operations without a mounted caller. The audit covers direct calls from the current product. A separate workflow or the worker may already have been able to do the same job.

| Count | Disposition | Where to verify |
| ---: | --- | --- |
| 98 | Specialist owner tasks, including 46 queries and 52 changes | Open owner records, select an area and a task. Review the submitted values. Ten tasks require an original issuer record. |
| 3 | Supporting reads | Read the underwriting model, an original effect continuation or a Work objective by reference. |
| 6 | Deal comparison and evidence | Compare projection and activity. Review the context, exact object, belief view and evidence pin. |
| 2 | Dedicated decisions | Review a responsibility on a saved underwriting case or record a signed commercial statement for the correct Work. |
| 1 | Already mounted | The file upload called the private binary transport. The earlier audit missed that call. |
| 2 | Broker operations | The dispatch broker calls `check-dispatch` and `check-budget`. The latter can record a resource charge. The browser can read budget status. |
| 2 | Development inspections | The coalition and institution link inspections explicitly refuse a production environment. Both stay outside the product proxy. |

The owner controls reuse the signed proxy and backend authorization. An accepted request may still await execution or reconciliation. A case, original statement or evidence source has to exist and be available to the current owner. No form can issue a signature, confer rights or turn an unresolved effect into a reversal.

## Reproduce the browser journey

Install the pinned dependencies in the repository root and in `finnor-os`. Provide Chrome through `FINNOR_TEST_CHROMIUM` when it is outside the usual Linux locations. The following command creates a disposable local database and a private evidence directory. It uses local identities and bounded planning fixtures. There is no production tenant or external delivery.

```sh
cd finnor-os
node --import=tsx scripts/transformation/verify-owner-operations.mjs
```

Check the signed browser steps in `mounted-browser-result.json`, the selected controls in `mounted-tasks.json`, and the HTTP outcomes in `operation-boundaries.json`. The route pass uses missing references and invalid changes intentionally. An authorization or validation response only demonstrates refusal. The browser separately withdraws an unclaimed synthetic approval and the test verifies the database transition and a single audit entry. Keep the working directory private because it can contain source snapshots and local authentication traces.
