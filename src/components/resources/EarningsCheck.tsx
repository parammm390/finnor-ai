"use client"

import { useState } from "react"
import { csvLink, earningsCase } from "./example-data"
import s from "./DealGuide.module.css"

const dollars = (value: number) => "$" + value.toLocaleString("en-US")

export function EarningsCheck() {
  const [value, setValue] = useState("0")
  const scenario = earningsCase(value)
  return (
    <section id="sensitivity" className={s.check}>
      <h2>Test the setup portion of C-09</h2>
      <p id="setup-limit">
        Enter a hypothetical eligible amount from $0 to $200,000 in whole US dollars.
        The accepted case stays at $7,850,000. No value leaves this tab.
      </p>
      <div className={s.actions}>
        <label htmlFor="setup-usd">Eligible setup cost (USD)</label>
        <input id="setup-usd" type="text" inputMode="numeric" autoComplete="off" value={value}
          aria-invalid={!scenario} aria-describedby="setup-limit setup-result"
          onChange={(event) => setValue(event.currentTarget.value)} />
        <button type="button" onClick={() => setValue("150000")}>Meet the screen exactly</button>
        <button type="button" onClick={() => setValue("0")}>Reset</button>
      </div>
      <p role="status" id="setup-result">
        {scenario ? "Scenario EBITDA of " + dollars(scenario.total) + (scenario.gap > 0
          ? " falls short by " + dollars(scenario.gap) + "."
          : scenario.gap === 0 ? " matches the $8M screen." : " exceeds the screen by " + dollars(-scenario.gap) + ".")
          : "Enter whole dollars from 0 to 200000 to calculate and download a scenario."}
      </p>
      {scenario && (
        <div className={s.actions}>
          <a download="Elm-scenario.csv" href={csvLink([
            ["Synthetic Elm scenario", "USD", "Basis"],
            ["Reported EBITDA", 7600000, "Seller schedule v2"],
            ["Facility move", 250000, "M-14 including deposit"],
            ["Hypothetical setup", scenario.setup, "C-09 remains open"],
            ["Scenario EBITDA", scenario.total, "For sensitivity testing only"],
            ["Screen", 8000000, "Illustrative fund policy"],
          ])}>Download scenario CSV</a>
        </div>
      )}
    </section>
  )
}
