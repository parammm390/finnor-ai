"use client"

import { useState } from "react"
import type { CanvasChoices, CanvasAlternative } from "../../../../finnor-os/apps/api/lib/canvas-choices"
import { CommercialRecord } from "./CommercialRecord"
import { SourceDialog } from "./DecisionReview"
import { words } from "./decision-review"
import "./decision-review.css"

const terms = ["offer", "method", "trigger", "dueNow", "deferred", "reserve", "fee"] as const
const label = (value: string) => words(value.replaceAll("-", " "))
function date(at: string | number) {
  if (at === "entry") return "at entry"
  const stamp = new Date(at).toISOString()
  return <time dateTime={stamp}>{stamp.replace("T", " ").replace(".000Z", " UTC")}</time>
}
function description(row: CanvasAlternative) {
  return [row.offer, row.method ?? "no inquiry", label(row.trigger), row.dueNow + " now", row.deferred + " deferred"].join(" · ")
}

// Distance counts changed terms. No financial recomputation, supplier contact,
// mutation, ranking by profit or transfer of an old vote to this exploration.
export function closestFailedChoice(pin: CanvasAlternative, rows: CanvasAlternative[]) {
  const distance = (row: CanvasAlternative) => terms.filter(field => row[field] !== pin[field]).length
  return rows.filter(row => row.reasons.length > 0).sort((a, b) =>
    distance(a) - distance(b) || a.reasons.length - b.reasons.length || a.key.localeCompare(b.key))[0]
}

export function CommercialComparison({ view, live }: { view: CanvasChoices; live: () => boolean }) {
  const { result } = view.exploration
  const funding = view.financing
  const { alternatives, assumptions } = result
  const { floor, held, dueNow, collection } = assumptions.terms
  const nominated = alternatives.find(row => row.key === result.proposal)
  const [source, openSource] = useState<"terms" | "price" | null>(null)
  const [exploring, choose] = useState<string | null>(null)
  const row = alternatives.find(candidate => candidate.key === exploring) ?? nominated ?? alternatives[0]
  if (!row) return null
  const quote = view.quotes?.offers.find(item => item.id === row.offer)
  const citation = source === "price" ? quote?.priceCell : view.exploration.anchor
  const failure = closestFailedChoice(nominated ?? row, alternatives.filter(other => other !== (nominated ?? row)))
  const latest = Math.min(row.latest, Date.parse(view.latestExclusive), Date.parse(assumptions.terms.commitBy))
  const gaps = [...new Set([...row.missingRights, "fresh-vote", "funding-reservation", "destination-acceptance"])]
  return <section className="ct-review ct-choices" aria-label="Commercial alternatives">
    {funding && live() && <section aria-label="Financing decision">
      <p className="ct-eyebrow">FINANCING REVIEW · {funding.currency} MINOR UNITS · REVISION {funding.revision}</p>
      <h3>{label(funding.recommendation)}</h3>
      <p>{funding.dispositions.map(term => label(term.kind) + " " + label(term.status)).join(" · ")}. {label(funding.winningFact)}.</p>
      <dl>
        <div><dt>Proposed terms</dt><dd>{funding.assumptions.freshEquity} new equity with a {funding.assumptions.concession} seller concession</dd></div>
        <div><dt>Remaining room</dt><dd>Cash {funding.result.remaining} · Committee debt {funding.result.committee.debtRoom} · Coverage {funding.result.committee.coverageRoom}</dd></div>
        <div><dt>Closest failing change</dt><dd>{label(funding.nearestFailure.test)} fails with {funding.nearestFailure.failsWith} {label(funding.nearestFailure.change)}</dd></div>
        <div><dt>Displaced commitment</dt><dd>{funding.displaced.unit} · net {funding.displaced.net}</dd></div>
        <div><dt>Still required</dt><dd>{funding.missing.map(label).join(", ")}</dd></div>
        <div><dt>Review again before</dt><dd>{date(view.latestExclusive)}</dd></div>
      </dl>
      <p>For internal review only. No authority granted. A fresh vote is required.</p>
      <details><summary>Evidence and mandate</summary>
        <p>Evidence Work {funding.evidenceWorkId} · mandate {funding.mandateDigest} · checked {date(funding.asOf)}</p>
        {funding.evidence.map(row => <p key={row.field}>{row.field} · {row.reviewBindingDigest}</p>)}
      </details>
    </section>}
    <div className="ct-review__lead">
      <p className="ct-eyebrow">CONDITIONAL COMPARISON · {result.unit} · {result.currency} MINOR UNITS</p>
      <h3>{nominated ? "Terms worth reviewing" : "No available structure passes the checks"}</h3>
      {nominated && <p>{description(nominated)}</p>}
      <p>Exploring changes no records. No supplier commitment or payment is authorized here. A prior vote does not carry over.</p>
    </div>
    <div className="ct-choices__select">
      <label>Compare terms
        <select value={row.key} onChange={e => { openSource(null); choose(e.target.value) }}>
          {alternatives.map((option, index) => <option key={option.key} value={option.key}>
            {index + 1}. {description(option)}{option.reasons.length ? " · fails" : " · conditional"}
          </option>)}
        </select>
      </label>
      <button type="button" disabled={!exploring} onClick={() => { openSource(null); choose(null) }}>Reset comparison</button>
    </div>
    {quote && view.quotes && <section aria-label="Workbook changes">
      <h4>What changed</h4>
      <p>{view.quotes.previousPayable === view.quotes.currentPayable
        ? "Payable now remains " + view.quotes.currentPayable
        : "Payable now changed from " + view.quotes.previousPayable + " to " + view.quotes.currentPayable}.</p>
      <p>{quote.id} · {quote.withdrawn ? "Withdrawn" : "Quoted"} · {quote.priorPrice === null
        ? "New offer" : "Previous price " + quote.priorPrice} · Current price {quote.price} ·
        Minimum upfront {quote.minimum} · Deferral fee {quote.premium}</p>
      <p>Cash limits and quotes come from the workbook. The supplier must confirm the terms before any commitment.</p>
      <button type="button" onClick={() => { if (live()) openSource("price") }}>Open quoted price · {quote.priceCell.sheet} {quote.priceCell.address}</button>
    </section>}
    <p role="status">{row.reasons.length ? "Fails on " + row.reasons.map(label).join(", ") : "Conditional only"} ·
      Lowest balance {row.worst.balance} against a floor of {floor} · {row.worst.collection} collection, {date(row.worst.at)}</p>
    <dl className="ct-review__facts">
      <div><dt>Last safe review boundary</dt><dd>Before {date(latest)}. Binding commitment by {date(assumptions.terms.commitBy)}. No dispatch lead time is guaranteed.</dd></div>
      <div><dt>Who may act</dt><dd>You may compare the terms. Release, approval and delivery require their owners.</dd></div>
      <div><dt>Existing obligations</dt><dd>{held} held · {dueNow} due now · {row.displaced} displaced by this choice</dd></div>
      <div><dt>What must still happen</dt><dd>{gaps.map(label).join(" · ")}</dd></div>
      <div><dt>Payment term</dt><dd>{row.dueNow} now · fee {row.fee} · {row.reserved} reserved
        {row.trigger === "fixed" && <> · {row.deferred} due {date(assumptions.terms.fixedDue)}</>}
        {row.trigger === "on-collection" && <> · {row.deferred} due only on irrevocable collection of {collection.amount} ({collection.id})</>}
      </dd></div>
      <div><dt>Decline on refusal or silence</dt><dd>Cost {row.onRefusalOrSilence.cost} · prior hold {row.onRefusalOrSilence.retainPriorHold} stays in place</dd></div>
      <div><dt>Nearest failed alternative</dt><dd>{failure ? <>{description(failure)} · {failure.reasons.map(label).join(", ")} · minimum {failure.worst.balance} at {date(failure.worst.at)} ({failure.worst.collection} collection)
        <p>Fewest changed offer, inquiry, payment, reserve and fee terms from the proposed choice.</p></> : "No comparable failed proposal supplied."}</dd></div>
    </dl>
    <table><caption>Collection timing for the selected terms</caption>
      <thead><tr><th scope="col">Collection</th><th scope="col">Lowest balance</th><th scope="col">First breach</th><th scope="col">Still owed</th></tr></thead>
      <tbody>{row.histories.map(history => <tr key={history.collection}>
        <th scope="row">{history.collection}</th><td>{history.minimum.balance}</td>
        <td>{history.breach ? date(history.breach.at) : "None reported"}</td><td>{history.outstanding}</td>
      </tr>)}</tbody>
    </table>
    {row.histories.every(h => h.points) && <details><summary>Cash timeline for each collection outcome</summary>
      {row.histories.map(h => <div key={h.collection}><strong>{label(h.collection)} collection</strong>
        <ol className="ct-review__timeline">{h.points?.map(point =>
          <li key={point.at}>{date(point.at)} · available {point.balance}</li>)}</ol></div>)}
    </details>}
    <CommercialRecord key={JSON.stringify([view.workId, view.planRevisionId, view.decisionDigest, view.authorityRevision])} view={view} live={live} />
    <details><summary>Evidence, deadline and remaining budget</summary>
      <p>Original deadline {date(view.deadlineAt)} · {view.remaining.steps} steps · {view.remaining.queries} queries · {view.remaining.actions} actions · {view.remaining.estimatedCostMicros} cost micros</p>
      <p>Version <code>{view.previousVersionId}</code> → <code>{view.versionId}</code></p>
      <p>Work <code>{view.workId}</code> · plan <code>{view.planRevisionId}</code> · attempt <code>{view.plannerAttemptId ?? "Unavailable"}</code></p>
      <p>Decision <code>{view.decisionDigest}</code></p>
    </details>
    <div className="ct-review__actions"><button type="button" onClick={() => { if (live()) openSource("terms") }}>Open cited terms · {view.exploration.anchor.sheet} {view.exploration.anchor.address}</button></div>
    {source && citation && <SourceDialog citation={{
      documentId: view.documentId, documentVersionId: view.versionId, byteSha256: view.sourceByteSha256,
      anchorId: citation.id, anchorHash: citation.hash, historical: false,
      context: source === "price" ? "Quoted price" : "Conditional terms",
    }} live={live} close={() => openSource(null)} />}
  </section>
}
