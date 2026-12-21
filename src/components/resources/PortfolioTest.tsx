"use client"

import { useState } from "react"
import { choices, initialReport, portfolioCase, type Choice } from "./portfolio-cases"
import s from "./DealGuide.module.css"

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })
const money = (amount: number) => usd.format(amount * 1000)

export function PortfolioTest() {
  const [selected, setSelected] = useState<Choice[]>(initialReport)
  const trial = portfolioCase(selected)
  return (
    <section className={s.check} id="simulator">
      <h2>Rebuild one of the 256 reports</h2>
      <p id="report-units">
        Each fictional September 2025 report can match the ledger, differ by $100,000 in either direction
        or be missing. Pick a state for each company. The case ID locates the same row in the files below.
      </p>
      <div className={s.companyGrid}>
        {trial.rows.map(({ id, ledger, value, gap }, i) => (
          <div key={id}>
            <label htmlFor={id}>{id}</label>
            <span>Ledger {money(ledger)}</span>
            <select id={id} value={selected[i]} aria-describedby="report-units"
              onChange={event => {
                const choice = choices.find(item => item === event.currentTarget.value)
                if (choice) setSelected(previous => previous.map((v, j) => j === i ? choice : v))
              }}>
              {choices.map(choice => <option key={choice} value={choice}>{choice}</option>)}
            </select>
            <span>{value === null ? "Report missing" : "Report " + money(value)}</span>
            <strong>{gap === null ? "Request report" : gap === 0 ? "Matches" : money(gap) + " difference"}</strong>
          </div>
        ))}
      </div>
      <div role="status" aria-live="polite" className={s.result}>
        <strong>{trial.id} · {trial.outcome}</strong>
        {trial.total === null || trial.absoluteGap === null
          ? <span>No complete total. Request {trial.missing.map(row => row.id).join(", ")}.</span>
          : <span>Reported total {money(trial.total)} · Sum of absolute differences {money(trial.absoluteGap)}</span>}
        {trial.errors.length > 0 && <span>Reconcile {trial.errors.map(row => row.id).join(", ")}.</span>}
      </div>
      <div className={s.actions}>
        <button type="button" onClick={() => setSelected(initialReport.map(() => "Match"))}>Match all ledgers</button>
        <button type="button" onClick={() => setSelected(initialReport)}>Reset to offsetting errors</button>
      </div>
    </section>
  )
}
