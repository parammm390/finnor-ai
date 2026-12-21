"use client"

import { useState } from "react"
import { trialChecks, trialVerdict, type TrialMark } from "@/content/software-selection"
import { csvLink } from "./example-data"
import s from "./DealGuide.module.css"

const candidates = ["Candidate A", "Candidate B"]
const states: TrialMark[] = ["Untested", "Pass", "Fail"]
const empty = () => candidates.map(() => trialChecks.map((): TrialMark => "Untested"))

export function TrialScorecard() {
  const [marks, setMarks] = useState(empty)
  const results = marks.map(trialVerdict)
  const exportRows = [
    ["Cypress reporting trial", "Required evidence", ...candidates],
    ...trialChecks.map(([item, check], i) => [item, check, ...marks.map(values => values[i])]),
    ["Buyer assessment", "Self-reported. No purchase authorization.", ...results],
  ]
  return (
    <section id="scorecard" className={s.check}>
      <h2>Score two reporting trials</h2>
      <p>
        Keep the names behind A and B in your own records. Mark a pass only after checking the saved output.
        A failed requirement blocks that candidate. Unchecked items stay open. Your choices reset on reload.
      </p>
      {trialChecks.map(([item, check], i) => (
        <fieldset key={item} className={s.criterion}>
          <legend>{item}</legend>
          <p>{check}</p>
          <div className={s.actions}>
            {candidates.map((name, j) => (
              <label key={name}>{name}
                <select aria-label={name + " · " + item} value={marks[j][i]} onChange={event => {
                  const next = states.find(value => value === event.currentTarget.value)
                  if (next) setMarks(prev => prev.map((row, r) => r === j ? row.map((v, c) => c === i ? next : v) : row))
                }}>
                  {states.map(value => <option key={value}>{value}</option>)}
                </select>
              </label>
            ))}
          </div>
        </fieldset>
      ))}
      <div role="status" className={s.result}>
        {candidates.map((name, j) => <span key={name}><strong>{name}</strong> · {results[j]}</span>)}
      </div>
      <div className={s.actions}>
        <a download="Cypress-buyer-trial.csv" href={csvLink(exportRows)}>Download my scorecard</a>
        <button type="button" onClick={() => setMarks(empty())}>Clear both trials</button>
      </div>
      <p className={s.note}>This is your assessment of the sample task. A pass carries no purchasing authority.</p>
    </section>
  )
}
