"use client"

import { useState } from "react"
import { choices, initialReport, portfolioCase, type Choice } from "./portfolio-cases"
import { PortfolioReview } from "./PortfolioReview"
import { pairResults } from "./portfolio-review"
import s from "./DealGuide.module.css"

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })
const money = (amount: number) => usd.format(amount * 1000)

export function PortfolioTest() {
  const [selected, setSelected] = useState<Choice[]>(initialReport)
  const trial = portfolioCase(selected)
  return (
    <>
      <section className={s.check} id="simulator" tabIndex={-1} style={{ scrollMarginTop: 100 }}>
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
        <div className={s.companyGrid}>
          {pairResults(trial).map(pair => (
            <div key={pair.label}>
              <strong>{pair.label}</strong>
              <span>Ledger {money(pair.ledger)}</span>
              <span>{pair.reported === null ? "Incomplete" : "Report " + money(pair.reported)}</span>
              {pair.reported !== null && <strong>{pair.match ? "Matches" : money(pair.reported - pair.ledger) + " difference"}</strong>}
            </div>
          ))}
        </div>
        <div className={s.actions}>
          <button type="button" onClick={() => setSelected(initialReport.map(() => "Match"))}>Match all ledgers</button>
          <button type="button" onClick={() => setSelected(initialReport)}>Reset to offsetting errors</button>
          <a href="#subtotals">Four matching subtotals</a>
          <a href="#grade">Grade a CSV</a>
        </div>
      </section>
      <PortfolioReview choose={setSelected} />
    </>
  )
}
