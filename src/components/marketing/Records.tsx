"use client"

import { useState } from "react"
import { ChevronRight } from "lucide-react"
import s from "./PrivateEquityPublicPage.module.css"

const records = [
  [
    "Deal",
    "Project Northstar",
    "Known",
    "The company is in diligence. The team is checking the model and the conditions required for closing.",
    "Deal brief · v3",
    "Investment case",
    "Open the base case for review.",
  ],
  [
    "Investment case",
    "Base case",
    "Known",
    "The base case uses $48.2M of annual revenue. The approved model stays in place during scenario work.",
    "Financials.xlsx · Row 8",
    "Underwriting model · v12",
    "Compare the downside case with the approved model.",
  ],
  [
    "Finding",
    "Customer concentration",
    "Conflicting",
    "The year-end report puts the top ten customers at 32% of revenue. The ledger says 35%. Neither file explains the gap.",
    "Cohorts.xlsx · v7 and Ledger.xlsx · v18",
    "Revenue durability",
    "Request the customer ID mapping from finance.",
  ],
  [
    "Risk",
    "Revenue durability",
    "Unknown",
    "Until the customer groups match, the downside from losing a large customer is uncertain.",
    "Risk register · Entry 4",
    "Customer concentration",
    "Ask the deal lead to review both estimates.",
  ],
  [
    "Work",
    "Reconcile top accounts",
    "In progress",
    "The analyst is matching the two customer lists. The request stays open until the grouping and totals agree.",
    "Diligence tracker · Request 4",
    "Customer concentration",
    "Check the new mapping before closing the request.",
  ],
  [
    "Evidence",
    "Customer report",
    "Known",
    "Version 7 of the customer report records the 32% figure. The file supports this observation even while the broader claim is disputed.",
    "Cohorts.xlsx · v7",
    "Reconcile top accounts",
    "Inspect the grouping applied to the ten largest accounts.",
  ],
  [
    "Committee question",
    "Downside case",
    "Open",
    "How would losing one large account affect the downside case? The committee needs a reconciled customer list.",
    "Review log.xlsx · Row 3",
    "Investment memo · Draft",
    "Bring the sensitivity analysis to the next review.",
  ],
  [
    "Decision",
    "Final approval",
    "Not recorded",
    "The committee has yet to record a decision. The draft memo cannot authorize a closing.",
    "Committee register · No vote recorded",
    "Closing readiness",
    "Keep closing on hold until the committee records a decision and all conditions are met.",
  ],
]

export function Records() {
  const [index, select] = useState(2)
  const [kind, title, state, copy, source, related, next] = records[index]
  return (
    <section id="records" className={s.section}>
      <h2>Company Brain</h2>
      <p className={s.lede}>
        Follow a question through the records behind it. Pick an item from the same sample deal to see its
        source and the next step.
      </p>
      <div className={s.records}>
        <div>
          {records.map(([item, name], i) => (
            <button key={item} aria-pressed={i === index} onClick={() => select(i)}>
              {name}
              <ChevronRight size={15} />
            </button>
          ))}
        </div>
        <article aria-live="polite">
          <span>
            {kind} · {state}
          </span>
          <h3>{title}</h3>
          <p>{copy}</p>
          <dl>
            {[
              ["Source", source],
              ["Linked record", related],
              ["Proposed next step", next],
            ].map(([term, value]) => (
              <div key={term}>
                <dt>{term}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </article>
      </div>
    </section>
  )
}
