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
  return [row.offer, row.method ?? "no inquiry", label(row.trigger), row.dueNow + " now", row.deferred + " deferred"].join(", ")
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
      <p className="ct-record-date"><span className="ct-facts"><span>{funding.currency} minor units</span><span>Revision {funding.revision}</span></span></p>
      <h3>{label(funding.recommendation)}</h3>
      <p>{funding.dispositions.map(term => label(term.kind) + " " + label(term.status)).join(", ")}. {label(funding.winningFact)}.</p>
      <dl>
        <div><dt>Proposed terms</dt><dd>{funding.assumptions.freshEquity} new equity with a {funding.assumptions.concession} seller concession</dd></div>
        <div><dt>Remaining room</dt><dd><span className="ct-facts"><span>Cash {funding.result.remaining}</span><span>Committee debt {funding.result.committee.debtRoom}</span><span>Coverage {funding.result.committee.coverageRoom}</span></span></dd></div>
        <div><dt>Closest failing change</dt><dd>{label(funding.nearestFailure.test)} fails with {funding.nearestFailure.failsWith} {label(funding.nearestFailure.change)}</dd></div>
        <div><dt>Displaced commitment</dt><dd><span className="ct-facts"><span>{funding.displaced.unit}</span><span>net {funding.displaced.net}</span></span></dd></div>
        <div><dt>Still required</dt><dd>{funding.missing.map(label).join(", ")}</dd></div>
        <div><dt>Review again before</dt><dd>{date(view.latestExclusive)}</dd></div>
      </dl>
      <p>For internal review only. No authority granted. A fresh vote is required.</p>
      <details><summary>Evidence and mandate</summary>
        <p><span className="ct-facts"><span>Evidence Work {funding.evidenceWorkId}</span><span>mandate {funding.mandateDigest}</span><span>checked {date(funding.asOf)}</span></span></p>
        {funding.evidence.map(row => <p key={row.field}><span className="ct-facts"><span>{row.field}</span><span>{row.reviewBindingDigest}</span></span></p>)}
      </details>
    </section>}
    <div className="ct-review__lead">
      <p className="ct-record-date"><span className="ct-facts"><span>{result.unit}</span><span>{result.currency} minor units</span></span></p>
      <h3>{nominated ? "Terms worth reviewing" : "No available structure passes the checks"}</h3>
      {nominated && <p>{description(nominated)}</p>}
      <p>Exploring changes no records. No supplier commitment or payment is authorized here. A prior vote does not carry over.</p>
    </div>
    <div className="ct-choices__select">
      <label>Compare terms
        <select value={row.key} onChange={e => { openSource(null); choose(e.target.value) }}>
          {alternatives.map((option, index) => <option key={option.key} value={option.key}>
            {index + 1}. {description(option)}{option.reasons.length ? " fails" : " conditional"}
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
      <p><span className="ct-facts"><span>{quote.id}</span><span>{quote.withdrawn ? "Withdrawn" : "Quoted"}</span><span>{quote.priorPrice === null
        ? "New offer" : "Previous price " + quote.priorPrice}</span><span>Current price {quote.price}</span><span>Minimum upfront {quote.minimum}</span><span>Deferral fee {quote.premium}</span></span></p>
      <p>Cash limits and quotes come from the workbook. The supplier must confirm the terms before any commitment.</p>
      <button type="button" onClick={() => { if (live()) openSource("price") }}><span className="ct-facts"><span>Open quoted price</span><span>{quote.priceCell.sheet} {quote.priceCell.address}</span></span></button>
    </section>}
    <p role="status"><span className="ct-facts"><span>{row.reasons.length ? "Fails on " + row.reasons.map(label).join(", ") : "Conditional only"}</span><span>Lowest balance {row.worst.balance} against a floor of {floor}</span><span>{row.worst.collection} collection, {date(row.worst.at)}</span></span></p>
    <dl className="ct-review__facts">
      <div><dt>Last safe review boundary</dt><dd>Before {date(latest)}. Binding commitment by {date(assumptions.terms.commitBy)}. No dispatch lead time is guaranteed.</dd></div>
      <div><dt>Who may act</dt><dd>You may compare the terms. Release, approval and delivery require their owners.</dd></div>
      <div><dt>Existing obligations</dt><dd><span className="ct-facts"><span>{held} held</span><span>{dueNow} due now</span><span>{row.displaced} displaced by this choice</span></span></dd></div>
      <div><dt>What must still happen</dt><dd>{gaps.map(label).join(", ")}</dd></div>
      <div><dt>Payment term</dt><dd><span className="ct-facts"><span>{row.dueNow} now</span><span>fee {row.fee}</span><span>{row.reserved} reserved</span></span>{row.trigger === "fixed" && <> {row.deferred} due {date(assumptions.terms.fixedDue)}</>}
        {row.trigger === "on-collection" && <> {row.deferred} due only on irrevocable collection of {collection.amount} ({collection.id})</>}
      </dd></div>
      <div><dt>Decline on refusal or silence</dt><dd><span className="ct-facts"><span>Cost {row.onRefusalOrSilence.cost}</span><span>prior hold {row.onRefusalOrSilence.retainPriorHold} stays in place</span></span></dd></div>
      <div><dt>Nearest failed alternative</dt><dd>{failure ? <><span className="ct-facts"><span>{description(failure)}</span><span>{failure.reasons.map(label).join(", ")}</span><span>minimum {failure.worst.balance} at {date(failure.worst.at)} ({failure.worst.collection} collection)</span></span><p>Fewest changed offer, inquiry, payment, reserve and fee terms from the proposed choice.</p></> : "No comparable failed proposal supplied."}</dd></div>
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
          <li key={point.at}><span className="ct-facts"><span>{date(point.at)}</span><span>available {point.balance}</span></span></li>)}</ol></div>)}
    </details>}
    <CommercialRecord key={JSON.stringify([view.workId, view.planRevisionId, view.decisionDigest, view.authorityRevision])} view={view} live={live} />
    <details><summary>Evidence, deadline and remaining budget</summary>
      <p><span className="ct-facts"><span>Original deadline {date(view.deadlineAt)}</span><span>{view.remaining.steps} steps</span><span>{view.remaining.queries} queries</span><span>{view.remaining.actions} actions</span><span>{view.remaining.estimatedCostMicros} cost micros</span></span></p>
      <p>Version <code>{view.previousVersionId}</code> → <code>{view.versionId}</code></p>
      <p>Work <code>{view.workId}</code> plan <code>{view.planRevisionId}</code> attempt <code>{view.plannerAttemptId ?? "Unavailable"}</code></p>
      <p>Decision <code>{view.decisionDigest}</code></p>
    </details>
    <div className="ct-review__actions"><button type="button" onClick={() => { if (live()) openSource("terms") }}><span className="ct-facts"><span>Open cited terms</span><span>{view.exploration.anchor.sheet} {view.exploration.anchor.address}</span></span></button></div>
    {source && citation && <SourceDialog citation={{
      documentId: view.documentId, documentVersionId: view.versionId, byteSha256: view.sourceByteSha256,
      anchorId: citation.id, anchorHash: citation.hash, historical: false,
      context: source === "price" ? "Quoted price" : "Conditional terms",
    }} live={live} close={() => openSource(null)} />}
  </section>
}
