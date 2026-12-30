"use client"

import { useEffect, useState } from "react"
import { RecordedFields } from "../controls/StructuredFields"
import { centropyGet } from "../lib/api"
import styles from "./CapitalReview.module.css"

type Pick = {
  selected: string[]; objective: string | null; maximumUniformCut: string | null
  binding: null | { constraintId: string; used: string; maximum: string; unit: string; period: number; scenarioId: string }
}
type Checked = {
  state: "CHECKED"; checked: number; unit: string; original: Pick; noNewPolicy: Pick
  hasStressableLimits: boolean; resources: unknown[]; commitments: unknown[]; constraints: unknown[]
  horizon: unknown; assumptions: string[]; minimumUtility: number
  stress: { bps: number; originalSurvives: boolean; feasible: number; best: Pick | null; costOfResilience: string | null; scenarios: unknown }[]
  alternatives: { id: string; action: string; kind: string; earliest: number; latest: number; inclusionCost: string | null; exclusionCost: string | null }[]
}
type Overview = {
  cut: string; digest: string; episodes: number; records: { kind: string; knowledgeAt: string; episodeId: string; ref: string }[]
  models: { episode: string; certificate: string; mandate: string; knowledgeAt: string; validUntil: string
    result: Checked | { state:"LIMIT"; policies:number } }[]
}

function Model({ result: r }: { result: Checked }) {
  const [scenario, setScenario] = useState(0)
  const level = r.stress[scenario]
  const names = (pick: Pick | null) => pick ? pick.selected.length ?
    pick.selected.map(id => r.alternatives.find(p => p.id === id)?.action ?? id).join(" + ") : "No new commitment" : "No feasible choice"
  const limit = r.original.binding
  return <>
    <p>FINNOR checked {r.checked} combinations across the supplied joint paths. It ranks feasible choices by their worst path, in {r.unit}. A tie favors fewer new commitments.</p>
    <div className={styles.line}><span>Original selection</span><strong>{names(r.original)} · {r.original.objective}</strong></div>
    <div className={styles.line}><span>No new commitment</span><strong>{r.noNewPolicy.objective ?? "Infeasible"}</strong></div>
    {limit ? <p>First constraint under a common cut to positive limits is {limit.constraintId} in period {limit.period} of {limit.scenarioId}. The original choice uses {limit.used} of {limit.maximum} {limit.unit}. Its threshold is approximately {(Number(r.original.maximumUniformCut)*100).toFixed(2)}%.</p> :
      <p>No positive financial or covenant limit is available to stress. Resilience is unknown.</p>}
    {r.hasStressableLimits && <label>Reduce available cash, credit, commitments, counterparty and covenant limits together after safety margins
      <select value={scenario} onChange={event => setScenario(Number(event.target.value))}>
        {r.stress.map((s,i) => <option key={s.bps} value={i}>{s.bps/100}% reduction · {s.feasible} feasible</option>)}
      </select>
    </label>}
    <h4>{names(level.best)}</h4>
    {level.best ? <p>Worst value {level.best.objective} {r.unit}. The common cut costs {level.costOfResilience} {r.unit} against the best choice at the original limits.</p>
      : <p>No selection passes the full check. Escalate the mandate and liquidity shortfall.</p>}
    {r.hasStressableLimits && <p>The original selection {level.originalSurvives ? "passes" : "fails"} this stress.</p>}
    <details><summary>Next actions and displacement costs</summary>
      {r.alternatives.map(a => <div key={a.id}><h4>{a.action} · periods {a.earliest}–{a.latest}</h4>
        <p>At the original limits, requiring this policy costs {a.inclusionCost ?? "an infeasible commitment"}. Excluding it costs {a.exclusionCost ?? "an infeasible change"}.</p>
        <RecordedFields value={a}/></div>)}
    </details>
    <details><summary>Joint paths and assumptions</summary><RecordedFields value={{ scenarios:level.scenarios, assumptions:r.assumptions, floor:r.minimumUtility, horizon:r.horizon }}/></details>
    <details><summary>Commitments, limits and concentration</summary><RecordedFields value={{ commitments:r.commitments, resources:r.resources, constraints:r.constraints }}/></details>
    <p className={styles.note}>These are estimates within the original model. Missing correlations, exit delays, fees and cash calls remain unknown unless supplied. Recheck current resources, obtain reservation authority and secure approval for the specific action before execution.</p>
  </>
}

export function FundReview() {
  const [fund, setFund] = useState<Overview | null>()
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void centropyGet<Overview>("private-equity/ic/learning",{ view: "fund" },controller.signal)
      .then(result => { if (!controller.signal.aborted) setFund(result) })
      .catch(() => { if (!controller.signal.aborted) setFund(null) })
    return () => controller.abort()
  }, [revision])
  if (fund === undefined) return <p role="status">Rechecking original allocation models…</p>
  if (fund === null) return <><p role="alert">The complete allocation history could not be verified. No ranking is available.</p>
    <button onClick={() => { setFund(undefined); setRevision(v => v+1) }}>Retry portfolio check</button></>
  return <>
    <h3>Fund resilience</h3>
    <p>{fund.models.length} checked models across {fund.episodes} allocation episodes available to this owner. Each model is a separate historical decision. Their balances cannot be added.</p>
    {!fund.models.length && <p>A fund recommendation requires a verified allocation model. Register the fund’s resources, committed uses, limits, choice set and joint paths in portfolio clearing first. No idle cash or missing exposure is assumed.</p>}
    {[...fund.models].reverse().map(m => <details key={m.certificate}>
      <summary>Decision of {m.knowledgeAt.slice(0,10)} · {m.episode}</summary>
      {m.result.state === "LIMIT" ? <p>Full comparison unavailable for these {m.result.policies} policies within the review budget.</p> : <Model result={m.result}/>}
      <RecordedFields value={{ mandate:m.mandate, certificate:m.certificate, validUntil:m.validUntil }}/>
    </details>)}
    <details><summary>Allocation and execution history · {fund.records.length}</summary><RecordedFields value={fund.records}/></details>
    <p className={styles.note}>Portfolio evidence checked at {fund.cut}. Source digest {fund.digest}.</p>
  </>
}
