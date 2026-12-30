"use client"

import { useEffect, useRef, useState } from "react"
import { BookOpen, ChevronRight, RefreshCw, X } from "lucide-react"
import { centropyGet, centropyPost } from "../lib/api"
import { RecordedFields } from "../controls/StructuredFields"
import { ResearchEvidence } from "./ResearchEvidence"
import { FundReview } from "./FundReview"
import { TermsLab } from "./TermsLab"
import styles from "./CapitalReview.module.css"

const path = "private-equity/ic/learning"
type Choice = {
  id: string; knownAt: string | null; title: string; action: string; rationale: string | null; decidedAt: string; entity: string
  receipt: string | null; packet: string | null; authority: string | null; actor: string | null; versions: number | null
  forecast: null | { horizon: string; benchmark: string; currency: string; probabilityTargetBeatsBenchmark: number
    lowReturnBps: number; expectedTargetReturnBps: number; highReturnBps: number
    alternatives: { action: string; terms: string; expectedReturnBps: number; downsideBps: number }[] }
  observation: { state: string; excess?: number; evidenceVersion?: string; targetReturnBps?: number; benchmarkReturnBps?: number }
}
type Score = { count: number; brier: number; calibrationError: number; repeatedHighConfidenceErrors: number;
  proxy: { regretBps: number; worstFivePercentBps: number } }
type Report = {
  cut: string; recommendation: string; digest: string
  coverage: { offered: number; declined: number; rejectedScored: number; rejectedWinners: string[]; outsideRange: string[]; scored: number; states: Record<string, number> }
  hypotheses: { risk: string; change: string; cases: string[]; meanForecast: number; proposedProbability: number; possibleRate: number[] }[]
  decisions: Choice[]
  audit: { scores: Record<string, Score | null>; offered: number; holdout: number; comparisons: unknown[]; regimes: unknown[] }
  economics: { blockers: string[] }
}
const label = (key: string) => key.toLowerCase().replaceAll("_", " ")
const percent = (x: number) => (100*x).toFixed(1) + "%"
const names: Record<string, string> = {
  A: "Original forecast", B: "Pooled history", C: "Matched history", D: "Recent base rate",
  withoutRisk: "Without risk category", withoutRegimeAndRisk: "Forecast band only",
}

function Observation({ item, refresh }: { item: Choice; refresh: () => void }) {
  const [message, setMessage] = useState("")
  const [sent, setSent] = useState(false)
  const lock = useRef(false)
  const forecast = item.forecast
  if (!forecast || item.observation.state !== "MISSING") return null
  return <form className={styles.form} onSubmit={async event => {
    event.preventDefault()
    if (lock.current) return
    const data = new FormData(event.currentTarget)
    lock.current = true
    setSent(true)
    setMessage("Recording the observation…")
    const id = crypto.randomUUID()
    try {
      const result = await centropyPost<{ row: { id: string } }>("private-equity/digital-twin", {
        operation: "record-outcome", id, decisionId: item.id, subjectType: "external_organization", subjectId: item.entity,
        outcomeType: "capital.target-return.v1", validFrom: forecast.horizon, observedAt: new Date().toISOString(),
        description: data.get("source"), evidence: { evidenceSourceId: data.get("evidence"), evidenceVersionId: data.get("version") },
        observedValue: { currency: forecast.currency, benchmark: forecast.benchmark,
          targetReturnBps: Number(data.get("target")), benchmarkReturnBps: Number(data.get("benchmark")) },
      })
      if (result.row.id !== id) throw new Error()
      refresh()
    } catch {
      setMessage(`Unable to confirm observation ${id}. Refresh and check the record before another attempt.`)
    }
  }}>
    <h4>Record a target observation</h4>
    <p>Use total returns through {forecast.horizon} in {forecast.currency}. Enter 100 basis points for 1%. The source must cover this horizon. This adds a permanent record.</p>
    <label>Target return (bps)<input type="number" name="target" min={-10000} max={1000000} required /></label>
    <label>{forecast.benchmark} return (bps)<input type="number" name="benchmark" min={-10000} max={1000000} required /></label>
    <label>Evidence source ID<input required name="evidence" /></label>
    <label>Evidence version ID<input required name="version" /></label>
    <label>Source and calculation<input name="source" required maxLength={500} /></label>
    <button type="submit" disabled={sent}>Append observation</button>
    <span role="status">{message}</span>
  </form>
}

function Decision({ item, cut, refresh }: { item: Choice; cut: string; refresh: () => void }) {
  const [expanded, setExpanded] = useState(false)
  const [basis, setBasis] = useState<unknown>()
  const [loading, setLoading] = useState(false)
  async function inspect() {
    setLoading(true)
    try {
      const record = await centropyGet<{ pins: unknown }>(path, { decision: item.id, asOf: cut })
      setBasis(record.pins)
    } catch { setBasis("Original revisions unavailable. Refresh the review to check access and history.") }
    finally { setLoading(false) }
  }
  return <details className={styles.row} onToggle={e => setExpanded(e.currentTarget.open)} id={`capital-${item.id}`}>
    <summary><ChevronRight size={15}/><span><small>{item.decidedAt.slice(0,10)} · {label(item.action)}</small>{item.title}</span>
      <strong>{item.observation.excess === undefined ? label(item.observation.state) : `${item.observation.excess} bps vs benchmark`}</strong>
    </summary>
    <p>{item.rationale ?? "No rationale recorded."}</p>
    {item.forecast && <><h4>At the decision</h4><RecordedFields value={item.forecast} /></>}
    <h4>Subsequent evidence</h4><RecordedFields value={item.observation} />
    <Observation item={item} refresh={refresh}/>
    {expanded && item.forecast && <TermsLab forecast={item.forecast} decision={item.decidedAt} observation={item.observation}/>}
    <h4>Source records</h4><RecordedFields value={{ decision: item.id, at: item.decidedAt, actor: item.actor,
      authority: item.authority, receipt: item.receipt, packet: item.packet }} />
    {item.versions ? <button onClick={inspect} disabled={loading}>{loading ? "Checking…" : `Inspect ${item.versions} original revision(s)`}</button> : null}
    {basis !== undefined && <RecordedFields value={basis} />}
  </details>
}

function Summary({ report }: { report: Report }) {
  const c = report.coverage
  return <>
    <p className={styles.lead}>{report.recommendation}</p>
    <h3>Evidence coverage</h3>
    <p>{c.scored} of {c.offered} decisions have a matched outcome. Of {c.declined} rejections, {c.rejectedScored} have one.</p>
    {c.offered > 0 && <div className={styles.bar} aria-hidden>{Object.entries(c.states).map(([state,count]) =>
      <span key={state} style={{ flex:count }} data-state={state} />)}</div>}
    {Object.entries(c.states).map(([state,count]) => <div key={state} className={styles.line}><span>{label(state)}</span><b>{count}</b></div>)}
    {!c.offered && <p>Use the forecast option when finalizing a committee decision. At its horizon, add the target and benchmark returns in the ledger with the exact evidence version.</p>}
    {!!c.rejectedWinners.length && <details><summary>Declined targets above benchmark · {c.rejectedWinners.length}</summary>
      <p>Revisit the screening rationale. The price and return available to the fund are unknown.</p>
      {report.decisions.filter(d => c.rejectedWinners.includes(d.id)).map(d => <p key={d.id}>{d.title} · +{d.observation.excess} bps · {d.id}</p>)}
    </details>}
    {!!c.outsideRange.length && <details><summary>Outcomes outside the forecast range · {c.outsideRange.length}</summary>
      {report.decisions.filter(d => c.outsideRange.includes(d.id)).map(d => <p key={d.id}>{d.title} · {d.observation.targetReturnBps} bps against {d.forecast?.lowReturnBps} to {d.forecast?.highReturnBps} bps · {d.id}</p>)}
    </details>}
    {report.hypotheses.map(h => <section key={h.risk}><h3>Test a change in {h.risk}</h3><p>{h.change}</p>
      <p>Mean forecast {percent(h.meanForecast)}. The proposed estimate after shrinkage is {percent(h.proposedProbability)}. Counting all unknowns as misses or hits gives an observed success range of {h.possibleRate.map(percent).join(" to ")}.</p>
      <small>Cases with high-confidence misses</small>{h.cases.map(id => <p key={id}>{report.decisions.find(d => d.id === id)?.title} · {id}</p>)}
    </section>)}
    <h3>Distance to 100×</h3><p>Unknown. Measuring verified value per operating dollar requires all three inputs.</p>
    <ul>{report.economics.blockers.map(blocker => <li key={blocker}>{blocker}</li>)}</ul>
    <p className={styles.note}>Review only. A target beating its benchmark cannot establish what a purchase would have earned. No capital has been committed.</p>
  </>
}

// Reconstruct the test population and score from the owner's records. The
// browser does not use server-computed labels, predictions or loss terms.
function reproduced({ decisions, audit }: Report) {
  const first = new Map<string,Choice>()
  for (const d of decisions) if (d.forecast && d.knownAt && !first.has(d.entity)) first.set(d.entity,d)
  const later = Array.from(first.values()).slice(Math.floor(first.size/2))
  let count = 0, loss = 0, regret = 0
  for (const { observation, forecast } of later) {
    if (observation.state !== "OBSERVED") continue
    if (observation.targetReturnBps === undefined || observation.benchmarkReturnBps === undefined) return false
    const margin = observation.targetReturnBps - observation.benchmarkReturnBps
    const p = forecast!.probabilityTargetBeatsBenchmark
    loss += margin > 0 ? (1-p)**2 : p**2
    regret += p > .5 ? Math.max(0, -margin) : Math.max(0, margin)
    count++
  }
  const a = audit.scores.A
  if (first.size !== audit.offered || later.length !== audit.holdout) return false
  return !count ? a === null : !!a && a.count === count && Math.abs(a.brier-loss/count)<1e-10 &&
    Math.abs(a.proxy.regretBps-regret/count)<1e-10
}

function Comparison({ audit }: { audit: Report["audit"] }) {
  return <>
    <h3>Historical forecast replay</h3>
    <p>One forecast per target. Of {audit.offered} eligible forecasts, {audit.holdout} fall in the later test period. Benchmarks use only outcomes already known at each decision.</p>
    {audit.scores.A ? <><p>This browser independently reproduced the original test count, Brier score and regret from the ledger. Lower Brier scores and calibration errors are better. Regret compares a one-unit exposure with keeping the benchmark, in basis points.</p>
      <div className={styles.scroll}><table><thead><tr><th>Method</th><th>Scored</th><th>Brier</th><th>Calibration error</th><th>Regret</th><th>Worst 5%</th></tr></thead>
        <tbody>{Object.entries(audit.scores).map(([arm,m]) => m && <tr key={arm}><td>{names[arm]}</td><td>{m.count}</td><td>{m.brier.toFixed(4)}</td>
          <td>{percent(m.calibrationError)}</td><td>{m.proxy.regretBps.toFixed(1)}</td><td>{m.proxy.worstFivePercentBps.toFixed(1)}</td></tr>)}</tbody></table></div>
      <details><summary>Challenger decisions</summary><RecordedFields value={audit.comparisons}/></details>
      <details><summary>Results by market regime</summary><RecordedFields value={audit.regimes}/></details>
    </> : <p>No mature observations in the test period.</p>}
    <h3>Other evidence for this owner</h3>
    {["Controlled verification", "Prospective shadow", "Realized economics"].map(k => <div className={styles.line} key={k}><span>{k}</span><span>No linked result</span></div>)}
    <ResearchEvidence/>
  </>
}

export function CapitalReview({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [report, setReport] = useState<Report>()
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const [tab, setTab] = useState("Findings")
  const [filter, setFilter] = useState("")
  const refresh = () => { setReport(undefined); setFailed(false); setRevision(n => n + 1) }
  useEffect(() => {
    const element = dialog.current, previous = document.activeElement
    element?.showModal()
    return () => { element?.close(); if (previous instanceof HTMLElement) previous.focus({ preventScroll:true }) }
  }, [])
  useEffect(() => {
    const abort = new AbortController()
    void centropyGet<Report>(path, undefined, abort.signal).then(data => {
      if (!abort.signal.aborted) {
        if (!reproduced(data)) { setFailed(true); return }
        setReport(data)
      }
    }).catch(() => { if (!abort.signal.aborted) setFailed(true) })
    return () => abort.abort()
  }, [revision])
  const rows = report?.decisions.filter(d => [d.id,d.title,d.action,d.forecast?.benchmark,label(d.observation.state)].join(" ").toLowerCase().includes(filter.toLowerCase())).reverse()
  return <dialog className={styles.review} ref={dialog} aria-labelledby="capital-title" onCancel={onClose}>
    <header><div><small>Investment committee</small><h2 id="capital-title">Capital review</h2></div>
      <button type="button" onClick={refresh} aria-label="Refresh capital review"><RefreshCw size={16}/></button>
      <button type="button" onClick={onClose} aria-label="Close capital review"><X size={18}/></button></header>
    {failed ? <p role="alert">The review is unavailable. Check owner access or retry the read.</p> : !report ? <p role="status">Checking decisions and later evidence…</p> :
      <><nav aria-label="Capital review sections">{["Findings","Ledger","Replay","Fund"].map(key =>
        <button type="button" key={key} aria-pressed={key === tab} onClick={() => setTab(key)}>{key}</button>)}</nav>
      <div className={styles.body}>
        {tab === "Fund" ? <FundReview/> : tab === "Findings" ? <Summary report={report}/> : tab === "Replay" ? <Comparison audit={report.audit}/> :
          <><input type="search" aria-label="Filter decisions" value={filter} onChange={event => setFilter(event.target.value)} placeholder="Find a decision, benchmark or status" />
          {rows?.map(item => <Decision key={item.id} item={item} cut={report.cut} refresh={refresh}/>)}
          {!rows?.length && <p>{filter ? "No matching decisions." : "No recorded decisions in this review."}</p>}</>}
      </div>
      <footer title={report.digest}><BookOpen size={14}/> Latest {report.coverage.offered} of up to 100 decisions · {report.cut.slice(0,16).replace("T"," ")} UTC</footer></>}
  </dialog>
}
