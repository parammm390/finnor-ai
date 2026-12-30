"use client"

import { useEffect, useState, type FormEvent } from "react"
import { z } from "zod"
import { centropyPostRead, CentropyApiError } from "../lib/api"
import "./investment-review.css"

const s = z.string()
const amount = z.string().regex(/^-?\d+(?:\.\d+)?$/)
const list = z.array(s)
const response = z.object({ workId: z.uuid(), report: z.object({
  executionAuthorityGranted: z.literal(false), decision: s, next: s, reverse: s, counterargument: s,
  cutoff: z.iso.datetime(), basis: z.enum(["scenario", "exhibits"]), yearEnd: s.nullable(),
  gaps: list, limitations: list, families: z.array(list),
  evidence: z.array(z.object({ metric: s, claims: z.array(z.object({ ref: s, value: amount })) })),
  revisions: z.array(z.object({ ref: s, period: s, from: amount, to: amount, change: amount })),
  pins: z.array(z.object({ ref: s, sourceId: z.uuid(), versionId: z.uuid(), hash: s, asOf: s, previousVersion: z.uuid().nullable() })),
  screen: z.object({ wc: amount.nullable(), cashGap: amount.nullable(), probability: z.number().min(0).max(1).nullable() }).nullable(),
  graph: z.array(z.object({ id: s, claim: s, status: s, supporting: list, opposing: list, dependsOn: list,
    materiality: s, uncertainty: s, falsify: s, unresolved: list })),
  theses: z.array(z.object({ name: s, argument: s, reverse: s })),
  model: z.object({
    expectedNpv: amount, priceLimit: amount.nullable(), openingEquity: amount, alternativeProceeds: amount,
    breakPoint: z.object({ failure: s, state: s, shocks: list, tested: z.number(), distance: z.number() }).nullable(),
    paths: z.array(z.object({ name: s, weightBps: z.number(), failure: s.nullable(), exitEquity: amount, npv: amount,
      years: z.array(z.object({ year: z.number(), revenue: amount, ebitda: amount, interest: amount, taxes: amount,
        wcChange: amount, claim: amount, paydown: amount, cash: amount, headroom: amount, debt: amount })) })),
    sensitivity: z.array(z.object({ omitted: s, npvChange: amount, remainingFailure: s.nullable() })),
    tests: z.array(z.object({ question: s, cost: amount, gross: amount, net: amount, eligible: z.boolean(),
      ifPositive: z.object({ expectedNpv: amount }).nullable(), ifNegative: z.object({ expectedNpv: amount }).nullable(),
      positive: s, negative: s, probability: amount })),
  }).nullable(),
}) })
type Report = z.infer<typeof response>["report"]

const facts: Record<string, string> = {
  operatingCash: "Operating cash flow", netIncome: "Net income", currentAssets: "Current assets",
  currentLiabilities: "Current liabilities", assets: "Total assets", liabilities: "Total liabilities",
  sales: "Annual sales", priorSales: "Prior sales", topCustomerSales: "Largest account sales",
  cash: "Available cash", dueWithinYear: "Debt due in 12 months", disputedClaim: "Disputed payment",
}
const operations = {
  salesA: "Cohort A sales", retentionA: "A retention · bp", salesB: "Cohort B sales", retentionB: "B retention · bp",
  priceBps: "Price rise · bp", priceResponseBps: "Response factor · bp", newSales: "New annual sales",
  grossMarginBps: "Gross margin · bp", fixedCosts: "Annual fixed costs", workingCapitalBps: "Working capital / sales · bp",
  capex: "Annual capex", taxBps: "Cash tax rate · bp",
}
const terms = {
  ask: "Entry enterprise value", opening: "Cash funded at close", minCash: "Cash floor", debt: "Acquisition debt",
  interestBps: "Interest · bp", maturityYear: "Maturity year · 1–3", maxLeverage: "Debt limit · × EBITDA",
  refinanceMultiple: "Refinancing · × EBITDA", exitMultiple: "Exit · × EBITDA", alternativeBps: "Alternative yield · bp",
  failureRecoveryBps: "Breach recovery · bp", budget: "Diligence budget",
}
const downside = {
  weightBps: "Stress probability · bp", startYear: "Stress year · 1–3", churnBps: "Added churn · bp",
  competitionBps: "New sales lost · bp", spreadBps: "Rate increase · bp", claim: "One-time payment", exitCut: "Exit multiple cut · ×",
}
const signal = { cost: "Test cost", normal: "Positive if base · bp", stressed: "Positive if stressed · bp" }

function Fields({ fields, optional = false }: { fields: Record<string, string>; optional?: boolean }) {
  return <div className="ir-fields">{Object.entries(fields).map(([name, label]) =>
    <label key={name}>{label}<input name={name} required={!optional} inputMode="decimal" autoComplete="off"
      pattern={label.includes("· bp") || label.includes("year ·") ? "[0-9]+" : "-?[0-9]+([.][0-9]{1,4})?"} /></label>)}</div>
}

function assumptions(form: FormData) {
  const read = (key: string) => String(form.get(key) ?? "").trim()
  const bp = (key: string) => Number(read(key))
  const state = { weightBps: bp("weightBps"), startYear: bp("startYear"), churnBps: bp("churnBps"),
    competitionBps: bp("competitionBps"), spreadBps: bp("spreadBps"), claim: read("claim"), exitCut: read("exitCut") }
  return {
    cohorts: ["A","B"].map(key => ({ sales: read("sales" + key), retentionBps: bp("retention" + key) })),
    priceBps: bp("priceBps"), priceResponseBps: bp("priceResponseBps"), newSales: read("newSales"),
    grossMarginBps: bp("grossMarginBps"), fixedCosts: read("fixedCosts"), workingCapitalBps: bp("workingCapitalBps"),
    capex: read("capex"), taxBps: bp("taxBps"), ask: read("ask"), cash: read("opening"), minCash: read("minCash"),
    debt: read("debt"), interestBps: bp("interestBps"), maturityYear: bp("maturityYear"), maxLeverage: read("maxLeverage"),
    refinanceMultiple: read("refinanceMultiple"), exitMultiple: read("exitMultiple"), alternativeBps: bp("alternativeBps"),
    failureRecoveryBps: bp("failureRecoveryBps"), budget: read("budget"),
    regimes: [{ name: "Base", weightBps: 10000 - state.weightBps, startYear: 1, churnBps: 0, competitionBps: 0,
      spreadBps: 0, claim: "0", exitCut: "0" }, { name: "Stress", ...state }],
    tests: read("question") ? [{ question: read("question"), cost: read("cost"),
      positiveBps: [bp("normal"), bp("stressed")] }] : [],
  }
}

function usd(value: string | null): string {
  if (value === null) return "Unknown"
  if (value.startsWith("-")) return "−" + usd(value.slice(1))
  const [whole, cents] = value.split(".")
  return "$" + whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (cents ? "." + cents.slice(0, 4) + (cents.length > 4 ? "…" : "") : "")
}
function Results({ data, workId }: { data: Report; workId: string }) {
  const model = data.model, stress = model?.breakPoint, screen = data.screen
  return <section aria-label="Investment findings" className="ir-report">
    <div className="ir-verdict">
      <small>{data.basis === "exhibits" ? "Work evidence" : "Private assumptions"} · {data.yearEnd ?? "Period unconfirmed"} · No approval</small>
      <h3>{data.decision}</h3><p>{data.next}</p>
    </div>
    {data.revisions.map(v => <p key={v.ref}><strong>{v.ref} · {v.period} recurring revenue</strong><br/>
      {usd(v.from)} → {usd(v.to)} · Change {usd(v.change)}</p>)}
    {screen && <div className="ir-metrics">
      <div>Profit less operating cash<strong>{usd(screen.cashGap)}</strong></div>
      <div>Working capital<strong>{usd(screen.wc)}</strong></div>
      <div>Next-year negative cash flow<strong>{screen.probability === null ? "Unknown" : (screen.probability * 100).toFixed(1) + "%"}</strong></div>
    </div>}
    {screen?.probability != null && <p className="ed-muted">Experimental only. The estimate underperformed a tree model on the first historical screen and does not determine the recommendation.</p>}
    {model && <>
      <div className="ir-metrics">
        <div>Opening equity<strong>{usd(model.openingEquity)}</strong></div>
        <div>Expected NPV vs alternative<strong>{usd(model.expectedNpv)}</strong></div>
        <div>Break-even entry EV<strong>{usd(model.priceLimit)}</strong></div>
      </div>
      <p><strong>First break</strong> {stress ? [stress.state, stress.failure, stress.shocks.join(" + ") || "before shocks", stress.tested + " paths tested"].join(" · ") : "None on the stated grid."}</p>
      {model.tests.map(t => <p key={t.question}><strong>{t.question}</strong> · {t.eligible ? "Worth investigating" : "Outside budget or no net benefit"}<br/>
        Information value {usd(t.gross)} less {usd(t.cost)} cost = {usd(t.net)} net.
        Positive → {t.positive} {t.ifPositive && "(NPV " + usd(t.ifPositive.expectedNpv) + ")"}. Negative → {t.negative} {t.ifNegative && "(NPV " + usd(t.ifNegative.expectedNpv) + ")"}.</p>)}
      {model.sensitivity.length > 0 && <details><summary>What could prevent the worst loss?</summary>
        {model.sensitivity.map(v => <p key={v.omitted}>Remove {downside[v.omitted as keyof typeof downside]}. NPV changes by {usd(v.npvChange)} · {v.remainingFailure ?? "No remaining breach"}</p>)}
      </details>}
      {model.paths.map(p => <details key={p.name}><summary>{p.name} · {p.weightBps/100}% · {p.failure ?? "No breach"} · NPV {usd(p.npv)}</summary>
        <p>Exit equity {usd(p.exitEquity)} against {usd(model.alternativeProceeds)} in the alternative.</p>
        <div className="ir-table"><table><thead><tr><th>USD</th>{p.years.map(y => <th key={y.year}>Year {y.year}</th>)}</tr></thead>
          <tbody>{(["revenue","ebitda","interest","taxes","wcChange","claim","paydown","cash","debt","headroom"] as const).map(k =>
            <tr key={k}><th>{k === "wcChange" ? "Δ working capital" : k === "ebitda" ? "EBITDA" : k}</th>
              {p.years.map(y => <td key={y.year}>{usd(y[k])}</td>)}</tr>)}</tbody></table></div>
      </details>)}
    </>}
    <p><strong>Strongest objection</strong> · {data.counterargument}</p>
    <p><strong>Reopen when</strong> · {data.reverse}</p>
    <details><summary>Hypotheses and disconfirming evidence · {data.graph.length}</summary>
      {data.graph.map(n => <div className="ir-row" key={n.id}>
        <strong><span data-state={n.status}>{n.status}</span> {n.claim}</strong>
        <p>{n.materiality}. {n.uncertainty}</p>
        {n.supporting.length > 0 && <p>For · {n.supporting.join(" / ")}</p>}
        {n.opposing.length > 0 && <p>Against · {n.opposing.join(" / ")}</p>}
        {n.dependsOn.length > 0 && <p>Depends on {n.dependsOn.join(", ")}.</p>}
        {n.unresolved.length > 0 && <p>Still open · {n.unresolved.join(", ")}</p>}
        <p>{n.falsify}</p></div>)}
    </details>
    <details><summary>Five competing explanations</summary>
      {data.theses.map(t => <div key={t.name} className="ir-row"><strong>{t.name}</strong>
        <p>{t.argument}</p><p>{t.reverse}</p></div>)}</details>
    <details><summary>Sources, calculations and limits</summary>
      <p>Checked at {data.cutoff}. {data.basis === "scenario" ? "All values are assumptions." : "Only the recorded Work exhibits were checked."}</p>
      {data.pins.map(p => <p key={p.ref}><a href={`/centropy/desk/work?workId=${workId}&sourceId=${p.sourceId}&versionId=${p.versionId}${p.previousVersion ? "&compare=1" : ""}`}>{p.ref} · {p.asOf}</a> · SHA-256 {p.hash}</p>)}
      {data.evidence.map(f => <p key={f.metric}>{facts[f.metric]} · {f.claims.map(c => c.ref + " " + usd(c.value)).join(" / ")}</p>)}
      {data.basis === "exhibits" && data.families.map(f => <p key={f.join()}>Grouped sources · {f.join(", ")}</p>)}
      <p>Working capital equals current assets less current liabilities. The earnings gap equals net income less operating cash flow.</p>
      {model && <p>Cash rolls forward by EBITDA less interest, taxes, working capital increases, capex, claims and principal. Equity equals exit value plus cash less debt, floored at zero. NPV discounts terminal proceeds at the alternative yield and deducts opening equity.</p>}
      {[...data.gaps, ...data.limitations].map((line,i) => <p key={i}>{line}</p>)}
    </details>
  </section>
}

export default function InvestmentReview({ workId, canReadSources, revision, isCurrent }: {
  workId: string; canReadSources: boolean; revision: number; isCurrent: () => boolean
}) {
  const [open, setOpen] = useState(false)
  const [manual, setManual] = useState(!canReadSources)
  const [model, setModel] = useState(false)
  const [test, setTest] = useState(false)
  const [query, setQuery] = useState<Record<string, unknown>>()
  const [answer, setAnswer] = useState<{ query: unknown; revision: number; report?: Report; error?: string }>()
  const result = answer?.revision === revision && answer.query === query ? answer : undefined
  useEffect(() => {
    if (!open || !query) return
    const controller = new AbortController()
    const { signal } = controller
    void centropyPostRead(`works/${workId}/investigation`, query, { signal, isCurrent }).then(raw => {
      const value = response.parse(raw)
      if (value.workId !== workId || value.report.basis !== query.mode) throw Error("Scope changed")
      if (!signal.aborted && isCurrent()) setAnswer({ query, revision, report: value.report })
    }).catch(error => {
      if (signal.aborted || !isCurrent()) return
      const fields = error instanceof CentropyApiError ? z.object({ fields: list }).safeParse(error.details).data?.fields : undefined
      setAnswer({ query, revision, error: fields?.length ? "Check these fields · " + fields.join(", ") :
        "Analysis unavailable. Check the amounts, Work access and current source versions." })
    })
    return () => controller.abort()
  }, [isCurrent, open, query, revision, workId])

  function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const values = Object.fromEntries(Object.keys(facts).filter(k => form.get(k)).map(k => [k, form.get(k)]))
    setQuery({
      mode: manual ? "scenario" : "exhibits",
      ...(manual && Object.keys(values).length ? { statement: { yearEnd: form.get("yearEnd"), facts: values } } : {}),
      ...(model ? { model: assumptions(form) } : {}),
    })
  }
  return <section className="ir" aria-label="Investment analysis">
    <button type="button" className="ir-toggle" aria-expanded={open} onClick={() => {
      setOpen(!open)
      setQuery(undefined)
      setAnswer(undefined)
    }}>Investment analysis <span>{open ? "Close −" : "Open +"}</span></button>
    {open && <form onSubmit={run} onChange={() => { setAnswer(undefined); setQuery(undefined) }}>
      {canReadSources && <label><input type="checkbox" checked={!manual} onChange={e => setManual(!e.target.checked)} /> Use current Work exhibits</label>}
      {manual ? <>
        <p>Enter consolidated annual amounts in USD. Leave unknowns blank. Private assumptions stay separate from Work exhibits.</p>
        <label>Fiscal year end <input name="yearEnd" type="date" required={!model} /></label>
        <Fields fields={facts} optional />
      </> : <p>Compare dated exhibits and check annual statements. A changed or unavailable source can block the analysis.</p>}
      <label><input type="checkbox" checked={model} onChange={e => setModel(e.target.checked)} /> Model entry terms and stress a three-year hold</label>
      {model && <>
        <p>All amounts in USD. 100 basis points (bp) equal 1%. Enter zero only if assumed. New sales renew at cohort B’s rate. The price rise times the response factor reduces first-year retention and new bookings.</p>
        <h4>Operating assumptions</h4><Fields fields={operations} />
        <h4>Funding and alternative</h4><Fields fields={terms} />
        <h4>Joint stress</h4><Fields fields={downside} />
        <label><input type="checkbox" checked={test} onChange={e => setTest(e.target.checked)} /> Price an investigation</label>
        {test && <><label>Question <input name="question" required maxLength={160} /></label><Fields fields={signal} /></>}
      </>}
      <p className="ed-muted">Read-only draft. Nothing is saved, sent or approved.</p>
      <button className="ir-run" type="submit" disabled={!!query && !result}>Run analysis</button>
    </form>}
    {open && query && (!result ? <p role="status">Checking evidence and assumptions…</p> : result.report ?
      <Results data={result.report} workId={workId}/> : <p role="alert">{result.error}</p>)}
  </section>
}
