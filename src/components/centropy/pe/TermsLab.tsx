"use client"

import { useState } from "react"
import { referenceTerms, sensitivity, type Terms } from "../../../../finnor-os/packages/shared-types/src/capital-sensitivity"
import styles from "./CapitalReview.module.css"

type Forecast = {
  horizon: string; lowReturnBps: number; expectedTargetReturnBps: number; highReturnBps: number
  alternatives: { action: string; terms: string; expectedReturnBps: number; downsideBps: number }[]
}
const inputs: [keyof Terms, string][] = [
  ["price", "Entry price"], ["debt", "Debt at entry"], ["financingBps", "Annual debt cost (bps)"],
  ["upfront", "Fees and intervention cost"], ["operatingBps", "Operating effect (bps)"],
  ["compressionBps", "Exit haircut (bps)"], ["extensionMonths", "Extra holding months"],
  ["carryBps", "Annual growth during delay (bps)"], ["exitPayment", "Seller payment at exit"],
]
const amount = (n: number | null) => n === null ? "No feasible ceiling" : n.toLocaleString("en", {
  maximumFractionDigits: 2, minimumFractionDigits: 2,
})

export function TermsLab({ forecast: f, decision, observation }: {
  forecast: Forecast; decision: string; observation: { state: string; targetReturnBps?: number; benchmarkReturnBps?: number }
}) {
  const [terms, setTerms] = useState<Terms>(referenceTerms)
  const [choice, setChoice] = useState(0)
  const alternative = f.alternatives[choice]!
  const years = (Date.parse(f.horizon) - Date.parse(decision)) / 31_557_600_000
  const anchors: [string,number,number][] = [
    ["Downside",f.lowReturnBps,alternative.downsideBps],
    ["Expected",f.expectedTargetReturnBps,alternative.expectedReturnBps],
    ["Upside",f.highReturnBps,alternative.expectedReturnBps],
  ]
  if (observation.state === "OBSERVED" && observation.targetReturnBps !== undefined && observation.benchmarkReturnBps !== undefined)
    anchors.push(["Target vs benchmark",observation.targetReturnBps,observation.benchmarkReturnBps])
  const rows = anchors.map(([name, referenceBps, competingBps]) =>
    ({ name, case: sensitivity({ terms, years, referenceBps, competingBps }) }))
  return <section>
    <h4>Which terms would change the decision?</h4>
    <p>Conditional estimates per 100 of reference value. The price at parity is the highest upfront bid that matches the alternative, holding debt fixed. No purchase effect can be inferred.</p>
    <label>Use of the same equity
      <select value={choice} onChange={e => setChoice(Number(e.target.value))}>
        {f.alternatives.map((a,i) => <option key={i} value={i}>{a.action.replaceAll("_"," ")} · {a.terms}</option>)}
      </select>
    </label>
    <div className={styles.terms}>{inputs.map(([field, name]) => <label key={field}>{name}
      <input type="number" step={field === "extensionMonths" ? 1 : "any"} value={Number.isFinite(terms[field]) ? terms[field] : ""}
        onChange={event => setTerms({ ...terms, [field]: event.target.valueAsNumber })}/>
    </label>)}</div>
    <button type="button" onClick={() => { setTerms(referenceTerms); setChoice(0) }}>Reset terms</button>
    {rows.some(row => !row.case) ? <p role="alert">Check all terms. Debt must be below price. Enter a nonnegative cost, a haircut up to 10,000 bps and 0–120 extra months.</p> :
      <div className={styles.scroll} aria-live="polite"><table><thead><tr><th>Anchor</th><th>Price at parity</th><th>Equity return</th><th>Extra value</th><th>Unpaid claims</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.name}><td>{row.name}</td><td>{amount(row.case!.parityPrice)}</td>
          <td>{amount(row.case!.equityReturnBps/100)}%</td><td>{amount(row.case!.incremental)}</td><td>{amount(row.case!.claimsShortfall)}</td></tr>)}</tbody></table></div>}
    <p className={styles.note}>The downside uses both recorded downside returns. Upside holds the alternative at its expected return. The last row, when available, uses the observed target and benchmark as inputs. Debt compounds to exit. Equity has limited liability. The alternative earns zero during any delay. Tax and interim payouts are excluded. Edits stay here.</p>
  </section>
}
