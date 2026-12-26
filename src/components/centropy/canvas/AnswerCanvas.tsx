"use client"

import Link from "next/link"
import { z } from "zod"
import { useState } from "react"
import { PriceSensitivity } from "./PriceSensitivity"
import {
  documentSourceLocation, formatDocumentAmount, type DocumentValuation,
} from "../../../../finnor-os/packages/shared-types/src/document-financial-review"
import { closingReview, closingRiskIds, orderedClosingRisks } from "../../../../finnor-os/packages/shared-types/src/closing-review"
import { dealListEntries, dependencyLabel, evidenceGap, operationalQueryPresentation } from "../../../../finnor-os/packages/shared-types/src/operational-query-presentation"
import type { AnswerResult } from "./answer-result"
import { userMessage } from "../lib/user-message"
import "./answer-canvas.css"

function ValuationImpact({ valuation, onDownload }: { valuation: DocumentValuation; onDownload?: () => Promise<void> }) {
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState<string | null>(null)
  if (valuation.status === "requires_input") return <section className="ct-answer__gaps" aria-label="Valuation needs evidence">
    <h3>Valuation needs evidence</h3><p>{valuation.reason}</p>
  </section>
  const amount = (value: string) => formatDocumentAmount(value, valuation.currency)
  const funding = valuation.funding
  const forecast = "forecast" in valuation ? valuation.forecast : null
  async function download() {
    if (!onDownload) return
    setDownloading(true)
    setDownloadError(null)
    try { await onDownload() }
    catch (error) { setDownloadError(userMessage(error, "The diligence brief could not be downloaded.")) }
    finally { setDownloading(false) }
  }
  return <section aria-label="Valuation impact">
    <h3>Valuation impact</h3>
    <p>{valuation.scopeName}</p>
    <p><strong>{amount(valuation.enterpriseValueSpread)}</strong> difference in implied enterprise value at the supplied {valuation.entryMultiple}× multiple.</p>
    {"forecast" in valuation
      ? <><p>FY{valuation.forecast.year} management forecasts. The request treats dollar amounts as {valuation.currency}.</p><p>{valuation.forecast.definition}</p></>
      : <p>Annual EBITDA for {valuation.periodStart.slice(0, 10)} to {valuation.periodEnd.slice(0, 10)}. Keep both cases open until the earnings basis is reconciled.</p>}
    <div className="ct-answer__table ct-answer__scenarios"><table className={forecast ? "ct-answer__forecast" : undefined}>
      <caption>{forecast ? "Forecast sensitivities" : "Conditional entry scenarios"}</caption>
      <thead><tr><th scope="col">EBITDA source</th>{forecast ? <th scope="col">Forecast Adjusted EBITDA</th> : null}<th scope="col">Enterprise value</th>{funding.status === "calculated" ? <>
        <th scope="col">Equity price</th><th scope="col">Sponsor cash</th>
      </> : null}</tr></thead>
      <tbody>{valuation.cases.map(({ source, ebitda, enterpriseValue, funding: row }, index) => <tr key={index}>
        <th scope="row">{source.vintage ?? source.title} {documentSourceLocation(source.anchor)}</th>
        {forecast ? <td data-column="Forecast adjusted EBITDA">{amount(ebitda)}</td> : null}
        <td data-column="Enterprise value">{amount(enterpriseValue)}</td>{row ? <><td data-column="Equity price">{amount(row.equityPrice)}</td><td data-column="Sponsor cash">{amount(row.sponsorCash)}</td></> : null}
      </tr>)}</tbody>
    </table></div>
    {funding.status === "calculated"
      ? <p>Equity price deducts {amount(funding.netDebt)} net debt. Sponsor cash adds {amount(funding.fees)} in fees, with all equity funded by the sponsor and no rollover or other funding.</p>
      : <p>{funding.reason}</p>}
    {forecast ? <details className="ct-answer__inspection"><summary>Inspect exact forecast sources</summary><ul className="ct-answer__sources">
      {valuation.cases.map(({ source }) => <li key={documentSourceLocation(source.anchor)}>
        <strong><span className="ct-facts"><span>{source.title}</span><span>{documentSourceLocation(source.anchor)}</span></span></strong><p>Version {source.versionId}</p>
        {"quote" in source.anchor ? <blockquote>{source.anchor.quote}</blockquote> : null}
      </li>)}
    </ul></details> : null}
    <PriceSensitivity key={JSON.stringify(valuation.cases.map(row => row.source.versionId))}
      valuation={valuation} scope={valuation.scopeName} />
    {onDownload ? <button type="button" className="ct-answer__work-link" disabled={downloading} onClick={() => void download()}>
      {downloading ? "Preparing diligence brief…" : "Download diligence brief"}
    </button> : null}
    {downloadError ? <p role="alert">{downloadError}</p> : null}
  </section>
}

function DocumentReview({ review, onDownload }: { review: NonNullable<AnswerResult["documentReview"]>; onDownload?: () => Promise<void> }) {
  if (review.status === "stale") return <p className="ct-answer__basis">The source versions or coverage have changed. Run the comparison again to use the current documents.</p>
  if (review.status === "unavailable") return <p className="ct-answer__basis">The saved source comparison is unavailable under current access or source conditions.</p>
  return <>
    <p className="ct-answer__basis">{review.forecast
      ? `Compared two FY${review.forecast.year} management forecasts from one source PDF.`
      : <>Reviewed {review.documentsReviewed} {review.documentsReviewed === 1 ? "document" : "documents"} and found {review.comparableGroups} {review.comparableGroups === 1 ? "group" : "groups"} of figures with a matching period and basis.</>}</p>
    {review.gaps.length ? <section className="ct-answer__gaps" aria-label="Coverage gaps"><h3>Coverage gaps</h3><ul>{review.gaps.map(gap => <li key={gap}>{gap}</li>)}</ul></section> : null}
    {review.valuation ? <ValuationImpact valuation={review.valuation} onDownload={onDownload} /> : null}
    {!review.findings.length && !review.valuation ? <p>{review.comparableGroups ? "The comparable figures reviewed agree." : "The review found no group with comparable figures from at least two documents."}</p> : null}
    {review.findings.map((finding, index) => {
      const unit = finding.currency ?? finding.unit
      return <section key={index} aria-label={`${finding.metric} disagreement`}>
        <h3>{finding.metric} {finding.periodStart.slice(0, 10)} to {finding.periodEnd.slice(0, 10)}</h3>
        <p><span className="ct-facts"><span>{finding.frequency}</span><span>{finding.consolidation.replaceAll("_", " ").toLowerCase()}</span><span>{finding.calendar.replaceAll("_", " ").toLowerCase()}{finding.instrument !== "UNSPECIFIED" ? ` ${finding.instrument}` : ""}</span></span></p>
        <div className="ct-answer__table"><table>
          <caption>Conflicting source assertions</caption>
          <thead><tr><th scope="col">Source and location</th><th scope="col">Reported value</th></tr></thead>
          <tbody>{finding.assertions.map(({ value, source }, assertionIndex) => <tr key={assertionIndex}>
            <th scope="row">{source.title} {documentSourceLocation(source.anchor)}</th>
            <td>{formatDocumentAmount(value, unit)}</td>
          </tr>)}</tbody>
        </table></div>
        <p>Spread {formatDocumentAmount(finding.spread, unit)}. Reconcile the source definitions and supporting adjustments before using either figure in a decision.</p>
        <details className="ct-answer__inspection"><summary>Inspect exact document versions</summary><ul className="ct-answer__sources">
          {finding.assertions.map(({ source }, assertionIndex) => <li key={assertionIndex}>
            <strong>{source.title}</strong><p>Version {source.versionId}</p>
            {"quote" in source.anchor ? <blockquote>{source.anchor.quote}</blockquote> : null}
          </li>)}
        </ul></details>
      </section>
    })}
  </>
}

type SourceLink = (dealId: string, type: "pe_request" | "pe_workstream" | "pe_deal_risk" | "pe_finding" | "pe_dependency" | "pe_closing_condition" | "pe_closing_item", id: string) => string

function DealEvidence({ result, sourceLink }: { result: AnswerResult; sourceLink: SourceLink }) {
  const { record, dealId } = result
  const prose = () => <div className="ct-answer__prose">{record && record.intent !== "closing_readiness" ? operationalQueryPresentation(record, "canvas").summary : result.text}</div>
  if (!dealId || !record || record.status === "unavailable" || !["ok", "partial"].includes(record.status)) return prose()
  const partial = record.truncated || record.page?.truncated || record.page?.hasMore || record.status === "partial"
  const notice = partial && <p role="status">This is a partial result. Other records may be missing.</p>
  if ((record.intent === "open_findings" || record.intent === "open_deal_risks" || record.intent === "deal_workstreams") && record.rows.length) {
    const [type, noun] = record.intent === "open_findings" ? ["pe_finding", "finding"] as const
      : record.intent === "open_deal_risks" ? ["pe_deal_risk", "risk"] as const : ["pe_workstream", "workstream"] as const
    return <section className="ct-evidence" aria-label={result.title}>{notice}
      {dealListEntries(record).map(entry => <article key={entry.id}>
        <small>{entry.state}</small>
        <h3>{entry.label}</h3>
        {entry.response && <p>{entry.response}</p>}
        {entry.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
        <Link href={sourceLink(dealId, type, entry.id)}>Open current {noun} in World →</Link>
      </article>)}
    </section>
  }
  if (record.intent === "open_requests" && record.rows.length) {
    return <section className="ct-evidence" aria-label="Open diligence requests">{notice}
      {record.rows.map(row => <article key={row.id}>
        <small>{row.state}{typeof row.dueAt === "string" ? ` ${row.overdue ? "Overdue since" : "Due"} ${row.dueAt.slice(0, 10)}` : " No due date recorded"}</small>
        <h3>{String(row.requestText)}</h3>
        <p>{row.requiresAcceptedDeliverable ? "An accepted deliverable is required." : "Record fulfilment against the request."}</p>
        <p>{typeof row.ownerPartyId === "string" && typeof row.ownerPartyType === "string"
          ? <span title={row.ownerPartyId}><span className="ct-facts"><span>Owner</span><span>{row.ownerPartyType.replaceAll("_", " ")} {row.ownerPartyId.slice(0, 8)}</span></span></span> : "No owner recorded in this result."}</p>
        <Link href={sourceLink(dealId, "pe_request", row.id)}>Open current request in World →</Link>
      </article>)}
    </section>
  }
  if (record.intent === "critical_dependencies" && record.rows.length) {
    return <section className="ct-evidence" aria-label="Critical dependencies">{notice}
      {record.rows.map(row => <article key={row.dependencyId}>
        <small>{row.resolved ? "Resolved" : "Blocking"}{row.blockerDueAt ? ` Due ${row.blockerDueAt.slice(0, 10)}` : ""}</small>
        <h3>{dependencyLabel(row.blocker, row.blockerState, row.blockerLabel)}</h3>
        <p>{row.resolved ? "Previously blocked" : "Blocks"} {dependencyLabel(row.blocked, row.blockedState, row.blockedLabel)}</p>
        {row.ownerRefs.length ? <details><summary>Owner references</summary>
          {[...new Set(row.ownerRefs.map(owner => owner.partyType + " " + owner.partyId))].map(ref => <p key={ref}>{ref}</p>)}
        </details> : <p>No owner recorded</p>}
        <Link href={sourceLink(dealId, "pe_dependency", row.dependencyId)}>Open current dependency in World →</Link>
      </article>)}
    </section>
  }
  if (record.intent === "closing_readiness") {
    const review = closingReview(record)
    const blockers = closingRiskIds(record)
    const conditions: Record<string, unknown>[] = [...record.failedConditions, ...record.blockingConditions,
      ...(record.invalidWaivers ?? []).map(row => ({ ...row, state: "invalid waiver" }))]
    const links = [...conditions, ...record.unverifiedClosingItems].flatMap(row => {
      if (typeof row.id !== "string" || !z.string().uuid().safeParse(row.id).success) return []
      const condition = "condition" in row && typeof row.condition === "string"
      const title = condition ? row.condition : "item" in row ? row.item : null
      if (typeof title !== "string") return []
      const state = typeof row.state === "string" ? row.state.replaceAll("_", " ") : "Unverified"
      return [[row.id, <Link key={row.id} href={sourceLink(dealId, condition ? "pe_closing_condition" : "pe_closing_item", row.id)}>
        {state.charAt(0).toUpperCase() + state.slice(1)} · “{title}” →
      </Link>] as const]
    })
    const risks = Array.isArray(record.relevantDealRisks) ? record.relevantDealRisks : []
    const findings = Array.isArray(record.relevantFindings) ? record.relevantFindings : []
    const ordered = orderedClosingRisks<(typeof risks)[number]>(risks, blockers)
    const otherFindings = findings.filter(f => !risks.some(risk => risk.findingRefs?.includes(f.id)))
    const target = typeof record.targetClosingAt === "string" ? record.targetClosingAt : null
    const warnings = Array.isArray(record.epistemicWarnings) ? record.epistemicWarnings : []
    return <section className="ct-evidence ct-closing" aria-label="Closing evidence">
      <div className="ct-closing__signal" data-ready={review.ready}>
        <strong>{review.verdict}</strong>
        {target && <span>Target {target.slice(0, 10)}{record.verifiedClosing?.status !== "CLOSED" && Date.parse(target) < Date.parse(record.asOf) && " · Past due"}</span>}
      </div>
      <p>{typeof record.dealName === "string" ? record.dealName : "Selected deal"} · Required closing controls</p>
      <p>{review.verification}</p>
      <p>{review.next}</p>
      {links.length > 0 && <article><small>Outstanding requirements</small>{[...new Map(links).values()]}</article>}
      {record.integrityErrors?.length ? <article><small>Record errors</small>
        {record.integrityErrors.map((error, i) => <p key={i}>{error}</p>)}</article> : null}
      {record.blockingDependencies?.length ? <article><small>Dependencies blocking closing</small>
        {record.blockingDependencies.map(({ dependencyId, blocker, blocked }) => {
          if (typeof dependencyId !== "string" || !z.uuid().safeParse(dependencyId).success) return null
          const row = record.criticalDependencies?.find(d => d.dependencyId === dependencyId)
          const source = risks.find(r => r.id === row?.blocker.entityId && row?.blocker.entityType === "pe_deal_risk")
          const describe = (ref: unknown) => typeof ref === "object" && ref && "entityType" in ref && typeof ref.entityType === "string"
            ? ref.entityType.replace(/^pe_/, "").replaceAll("_", " ") : "record"
          return <Link key={dependencyId} href={sourceLink(dealId, "pe_dependency", dependencyId)}>
            {String(source?.statement || row?.blockerLabel || describe(blocker))} → {row?.blockedLabel || describe(blocked)}
            {row?.blockerDueAt && " · Due " + row.blockerDueAt.slice(0, 10)}
          </Link>
        })}</article> : null}
      {ordered.map(risk => {
        if (!z.string().uuid().safeParse(risk?.id).success || typeof risk?.statement !== "string") return null
        const connected = findings.filter(f => typeof f?.statement === "string" && Array.isArray(risk.findingRefs)
          && risk.findingRefs.includes(f.id) && z.string().uuid().safeParse(f.id).success)
        return <article key={risk.id}>
          <small>{blockers.has(risk.id) && "Closing blocker · "}{typeof risk.severity === "string" ? risk.severity + " risk" : "Deal risk"}</small>
          <h3>{risk.statement}</h3>
          {connected.map(f => <Link key={f.id} href={sourceLink(dealId, "pe_finding", f.id)}>{String(f.statement)} →</Link>)}
          {typeof risk.response === "string" && risk.response && <p>{risk.response}</p>}
          <Link href={sourceLink(dealId, "pe_deal_risk", risk.id)}>Review risk and owner →</Link>
        </article>
      })}
      {otherFindings.length > 0 && <article><small>Other findings</small>
        {otherFindings.map(f => z.uuid().safeParse(f.id).success && typeof f.statement === "string" &&
          <Link key={f.id} href={sourceLink(dealId, "pe_finding", f.id)}>{f.statement} →</Link>)}
      </article>}
      {warnings.length > 0 && <article><small>Evidence gaps · {warnings.length}</small>
        {warnings.map((w, i) => <p key={i}>{evidenceGap(w)}</p>)}
      </article>}
    </section>
  }
  return prose()
}

export function AnswerCanvas({ result, sourceLink, onInspectWork, onDownloadBrief }: {
  sourceLink: SourceLink
  result: AnswerResult; onInspectWork: () => void; onDownloadBrief?: () => Promise<void>
}) {
  const analysis = result.analysis
  const review = result.documentReview
  return <article className="ct-answer" aria-label="Answer and supporting calculations">
    <header className="ct-answer__header">

      <h2>{result.title}</h2>
      <div className="ct-answer__meta"><span>{analysis?.status === "checked" ? "Arithmetic checked" : analysis ? "Inputs needed" : review?.status === "reviewed" ? "Source versions checked" : review ? "Review unavailable" : result.record ? (result.record.status === "unavailable" ? "Source unavailable" : "Saved read") : "Response delivered"}</span><time dateTime={result.asOf}>{new Date(result.asOf).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</time></div>
    </header>
    {analysis ? <>
      <p className="ct-answer__basis">Conditional on the inputs you supplied. Financial interpretation and source assertions have not been independently verified.</p>
      {analysis.calculations.length ? <div className="ct-answer__table"><table>
        <caption>Calculated results</caption>
        <thead><tr><th scope="col">Result</th><th scope="col">Value</th></tr></thead>
        <tbody>{analysis.calculations.map(item => <tr key={item.id}><th scope="row">{item.label}</th><td>{item.value.formatted}</td></tr>)}</tbody>
      </table></div> : null}
      {analysis.gaps.length ? <section className="ct-answer__gaps" aria-label="Inputs or method needed"><h3>What’s needed to finish</h3><ul>{analysis.gaps.map((gap, index) => <li key={index}>{gap}</li>)}</ul></section> : null}
      {analysis.assumptions.length ? <section><h3>Supplied conditions</h3><ul>{analysis.assumptions.map((item, index) => <li key={index}>{item}</li>)}</ul></section> : null}
      {analysis.calculations.length ? <details className="ct-answer__inspection"><summary>Inspect formulas and exact values</summary><dl>{analysis.calculations.map(item => <div key={item.id}>
        <dt>{item.label}</dt><dd>{item.formula}</dd><dd className="ct-answer__exact">Exact value: {item.value.numerator}{item.value.denominator === "1" ? "" : ` / ${item.value.denominator}`} {item.value.unit === "scalar" ? "" : item.value.unit}</dd>
        <dd>Inputs: {item.inputRefs.map(id => analysis.sources.find(source => source.id === id)?.label ?? id).join(", ")}</dd>
      </div>)}</dl></details> : null}
      {analysis.sources.length ? <details className="ct-answer__inspection"><summary>Inspect supplied sources</summary><ul className="ct-answer__sources">{analysis.sources.map(source => <li key={source.id}><strong>{source.label}</strong><blockquote>{source.quote}</blockquote></li>)}</ul></details> : null}
    </> : review ? <DocumentReview key={result.asOf} review={review} onDownload={onDownloadBrief} /> : <DealEvidence result={result} sourceLink={sourceLink} />}
    <footer><button type="button" className="ct-answer__work-link" onClick={onInspectWork}>Inspect Work history</button></footer>
  </article>
}
