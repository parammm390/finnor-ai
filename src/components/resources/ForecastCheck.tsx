"use client"

import { useState } from "react"
import { approved, compareForecast, filePath, revision, shipmentSheet } from "./example-data"
import s from "./DealGuide.module.css"

const initial = revision.map(String)

export function ForecastCheck() {
  const [inputs, setInputs] = useState(initial)
  const scenario = compareForecast(inputs)
  const modified = initial.some((cell, i) => inputs[i] !== cell)
  return (
    <section className={s.check} id="forecast">
      <h2>Check the quarterly shipments</h2>
      <p>
        In each synthetic CSV, sum cells D10 through D13 and compare the result with D14.
        Try a different schedule in the last column. The original records stay fixed.
      </p>
      <div className={s.scroll} tabIndex={0} role="region" aria-label="Shipment schedules">
        <table>
          <caption>Harbor · FY2027 shipment units · Synthetic</caption>
          <thead>
            <tr><th scope="col">Quarter</th><th scope="col">v7</th><th scope="col">v8</th><th scope="col">Your scenario</th></tr>
          </thead>
          <tbody>
            {inputs.map((value, i) => (
              <tr key={i}>
                <th scope="row">Q{i + 1}</th>
                <td>{approved[i]}</td>
                <td>{revision[i]}</td>
                <td>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label={"Scenario Q" + (i + 1) + " units"}
                    aria-invalid={!/^[0-9]{1,6}$/.test(value)}
                    aria-describedby="forecast-result"
                    value={value}
                    autoComplete="off"
                    onChange={(event) => {
                      const next = event.currentTarget.value
                      setInputs((prior) => prior.map((cell, index) => index === i ? next : cell))
                    }}
                  />
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">FY2027</th>
              <td>{approved.reduce((a, b) => a + b, 0)}</td>
              <td>{revision.reduce((a, b) => a + b, 0)}</td>
              <td>{scenario?.total ?? "Invalid"}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p id="forecast-result" role="status">
        {!scenario ? "Enter a whole number from 0 to 999,999 in each quarter. Scenario download paused." : (
          <>
            {scenario.difference !== 0
              ? "Change from v7: " + scenario.difference.toLocaleString("en-US", { signDisplay: "always" }) +
                " units (" + scenario.percent.toLocaleString("en-US", { maximumFractionDigits: 2, signDisplay: "always" }) + "%)."
              : scenario.changed ? "Same annual total, different timing." : "All four quarters match the original."}
            {" "}Vote 04 applies only to v7. The scenario has no approval.
          </>
        )}
      </p>
      <div className={s.actions}>
        <button type="button" onClick={() => setInputs(["30", "30", "26", "34"])}>Move four units to Q4</button>
        <button type="button" onClick={() => setInputs(initial)}>Reset to v8</button>
      </div>
      <div className={s.actions}>
        <a download="Harbor-Forecast-v7.csv" href={filePath("Harbor-Forecast-v7.csv")}>Download v7</a>
        <a download="Harbor-Forecast-v8.csv" href={filePath("Harbor-Forecast-v8.csv")}>Download v8</a>
        {modified && scenario && (
          <a download="Harbor-scenario.csv" href={shipmentSheet("Scenario", scenario.values)}>Download scenario</a>
        )}
      </div>
    </section>
  )
}
