"use client"

import { useState } from "react"
import { comparisons, issuers, rowId } from "@/content/transaction-forecasts"
import s from "./DealGuide.module.css"
import c from "./ForecastComparison.module.css"

function fmt(value: number | null) {
  return value === null ? "Absent" : value.toLocaleString("en-US")
}

function short(name: string) {
  const [month, year, scenario] = name.split(" ")
  return month.slice(0, 3) + "’" + year.slice(-2) + (scenario === "alternative" ? " alt" : scenario ? " base" : "")
}

const choices = issuers.map(comparisons)

export function ForecastComparison() {
  const [company, setCompany] = useState(0)
  const [index, setIndex] = useState(choices[0].findIndex(row => row.left.name === "October 2025" && row.year === 2026))
  const issuer = issuers[company]
  const { left, right, year, changes } = choices[company][index]
  return (
    <section className={s.check} id="compare">
      <h2>Compare the same fiscal year</h2>
      <p>The delta is the second estimate minus the first. A blank in the filing stays absent. Two scenarios from one month show different assumptions for the same period.</p>
      <div className={c.inputs}>
        <label>Company
          <select value={company} onChange={e => { setCompany(Number(e.target.value)); setIndex(0) }}>
            {issuers.map((item, i) => <option key={item.name} value={i}>{item.name}</option>)}
          </select>
        </label>
        <label>Estimate year and projection sets
          <select value={index} onChange={e => setIndex(Number(e.target.value))}>
            {choices[company].map((item, i) => (
              <option key={i} value={i}>{item.year}E · {short(item.left.name)} / {item.left.name.startsWith("January 2025") && item.right.name.startsWith("January 2025") ? "alt" : short(item.right.name)}</option>
            ))}
          </select>
        </label>
      </div>
      <div className={s.scroll} role="region" aria-label="Projection changes" tabIndex={0}>
        <table className={c.table}>
          <caption>{issuer.name} · FY {year}E · USD millions</caption>
          <thead><tr>
            <th scope="col">Measure</th>
            <th scope="col" aria-label={left.name}>{short(left.name)}</th>
            <th scope="col" aria-label={right.name}>{short(right.name)}</th>
            <th scope="col">Delta</th>
          </tr></thead>
          <tbody>{changes.map(({ label, first, second, delta }) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td>{fmt(first)}</td><td>{fmt(second)}</td>
              <td>{delta === null ? "N/A" : (delta > 0 ? "+" : "") + fmt(delta)}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <p className={s.note} role="status">
        {issuer.name} · {year}E. {left.name} (p. {left.page}) — {left.use}. {right.name} (p. {right.page}) — {right.use}.
      </p>
      <div className={s.actions}>
        <a href={"#" + rowId(issuer.name, left.name, year)}>First source row · {left.name}</a>
        <a href={"#" + rowId(issuer.name, right.name, year)}>Second source row · {right.name}</a>
        <a href={issuer.source}>Open the filing · {issuer.filing}</a>
      </div>
    </section>
  )
}
