# Event-to-wake lock replay

The canonical comparison starts at `b834ca3fbd5fdf374cd97626c3fae4d79fb17e1b`. Both cuts use the same workload driver, application roles and disposable PostgreSQL settings.

## Transaction boundaries

- The signed Vapi completion handler authenticates the body and resolves its tenant, then records the receipt, integration event and any resulting wake in one transaction. It takes the material cut before the tenant event lock. A replay of the same provider receipt does not create a second event.
- Registration creates the immutable wait and schedules its deadline job. An indexed registration takes the material cut and looks up the first eligible committed event under that cut. Registration retains the exact matcher and the fenced wake claim. A publisher that enters the cut first commits an event the registering transaction can read. A publisher that enters after registration sees the committed wait.
- The deadline handler can return for a known terminal wait or a known immutable deadline that is still inside its settlement window. A due wait re-reads its state and examines committed events inside the same cut used by publishers. Deadline-only and unindexed shapes use the canonical search and tenant event lock. The two-second settlement window and ordering by occurrence time then receipt time stay in effect. A physical sort-key tie uses the canonical query for arbitration.
- Source and material owners continue to take their existing fence. Wake claims lock the Objective Loop and Work rows, require the current generation, and write the wait transition, Work event and unique wake job in the existing transaction.

## Workload and measurements

Each cut uses eight concurrent drivers and 32 durable waits per profile. Each profile includes 3,200 prior events of the same tenant and type. The local PostgreSQL 18.4 instance used 128 MB of shared buffers and synchronous commits. The driver uses signed completions at the registered Vapi route and calls the durable wait registration transaction and registered timeout handler. The restart proof separately uses the production worker queue and Objective Loop handler in a fresh process.

| Profile | Timed workload |
| --- | --- |
| Unrelated history | Register 16 waits with signed eligible events already committed and 16 with no matching event. Settle the remainder by timeout. |
| Independent keys | Deliver signed events before registration for some keys and after registration for the others. Verify the earliest occurrence and earliest receipt for events already present. |
| Shared key | Register 32 waits for one provider conversation. Half the historical events share that ID and predate the earliest accepted time. Contend 32 distinct signed deliveries on the conversation and verify that its one eligible event wakes every wait exactly once. |

The primary measure sums blocked time at PostgreSQL advisory acquisitions and logged non-advisory lock waits. It divides that sum by the count of distinct signed events committed plus terminal waits. A synthetic deadline event belongs to its wait. Time spent on duplicate delivery and terminal timer calls stays in the numerator. The probe uses the same PostgreSQL lock and measures actual advisory contention before returning to the client. PostgreSQL reports other lock waits that exceed the 1 ms logging threshold. Lock hold intervals use the client’s grant and transaction completion timestamps.

The performance series alternates five runs per cut. Separate diagnostic runs execute `EXPLAIN (ANALYZE, BUFFERS)` in the same transactions before representative candidate reads. Plans expose scan conditions, heap rows and filtered rows. The performance runs record how many rows the handler actually receives without that extra in-transaction query.

## Matched results

The 1/100 lock-wait gate failed. Across 240 settled items per trial, median aggregate lock wait fell from **153.77 ms to 50.29 ms per item**, or **32.70% of canonical**. All 480 waits on each cut matched the same expected outcome, exact source event or deadline, Work transition and single wake claim.

| Workload | Canonical wait ms/item, median and range | Indexed wait ms/item, median and range | Indexed share | Event rows returned per trial |
| --- | ---: | ---: | ---: | ---: |
| Unrelated history | 196.97 (190.65–234.16) | 62.39 (51.95–67.75) | 31.68% | 155,904 → 32 |
| Independent keys | 121.65 (110.07–145.45) | 43.37 (37.42–49.29) | 35.65% | 103,936 → 32 |
| Shared key | 147.94 (145.21–157.00) | 36.94 (31.20–45.53) | 24.97% | 102,400 → 0 |

Median lock acquisitions fell from 336 to 256 for the material lock and from 336 to 144 for the tenant event lock. Summed client-observed hold intervals fell from 6,159 ms to 2,110 ms for the material lock and from 5,665 ms to 904 ms for the event lock. These intervals overlap. The run captured contention on the material lock and no logged non-advisory waits above the probe threshold. Median measured wall time for the three profiles fell from 6.32 seconds to 2.31 seconds.

In the unrelated-history diagnostic, canonical registration and timeout each examined 3,248 event tuples. The conversation index returned two ordered registration candidates with four shared-buffer hits. The indexed missing-correlation timeout examined zero event tuples with two shared-buffer hits. The hot conversation’s registration read used the conversation and time constraints to examine zero event tuples where the canonical read examined all 3,200 historical events.

The ten sparse indexes occupied 3,096,576 bytes after the three profiles. The workload added 19,504 logical entries across them, counting two per historical or signed voice event and one per synthetic deadline event. The due path reads immutable wait metadata once before taking the cut, then re-reads under it. Every trial still schedules 96 deadline jobs and writes 96 wake jobs. The indexes introduce no additional worker or recovery job.

The material cut still serializes exact Work and Objective Loop writes and the durable wake job. Indexed reads constrain the history examined inside those transactions. Independent keys still share the publication fence. The held-lock and query traces are in [the evidence bundle](../../test-results/event-fabric/event-fabric-lock-traces.zip).

## Settlement and recovery

On both cuts a signed event at the exact deadline committed within the two-second grace window and satisfied its wait. A second signed delivery of that receipt produced one claim. A correctly backdated delivery committed after a settled timeout and left the timeout in place. The timer selected an eligible event that had committed without a claim, and the deadline-only wait took the canonical timeout path. SQL readbacks matched the event ID in the wait, wake claim and queued job.

A fresh process running as `finnor_worker` claimed the committed wake through the registered queue and completed it in one attempt. The Objective Loop consumed that claim and registered its exact follow-up action wait. The existing PostgreSQL regression suite also exercised the legacy long-text anchor fallback, source head revision, generation fencing and duplicate delivery.

## Reproduction

Use `finnor-os` in each checkout with the same pinned dependencies installed. Copy the replay driver into the canonical checkout so it imports the unmodified handlers and migrations there. Run the cuts sequentially on the same host.

```sh
node --import tsx scripts/centropy/replay-event-fabric.mts <output-directory>
EVENT_FABRIC_EXPLAIN_IN_TX=1 node --import tsx scripts/centropy/replay-event-fabric.mts <diagnostic-directory>
EVENT_FABRIC_CASES=4 EVENT_FABRIC_CHECKS_ONLY=1 node --import tsx scripts/centropy/replay-event-fabric.mts <boundary-directory>
```

The driver generates a new database, tenant, webhook secret and scoped worker for each execution. The evidence consists of the measured lock traces, the actual candidate-read plans and the independent Work, event and job readbacks.
