"use client"

import { useState } from "react"
import { Search } from "lucide-react"
import s from "./PrivateEquityResource.module.css"

const terms = [
  [
    "Company Brain",
    "A view of the deals, evidence, and work your account can access. It shows relationships already recorded in the underlying systems.",
  ],
  [
    "Deal context",
    "The specific strategy, opportunity, or deal that sets the scope of your investigation. Internally this is called a PE root.",
  ],
  [
    "Evidence status",
    "Known, unknown, stale, or conflicting. This tells you how well the current evidence supports a statement.",
  ],
  [
    "Underwriting lineage",
    "The path from a model output back to a version, the inputs it used, and the scenario that produced it.",
  ],
  [
    "Investment committee (IC)",
    "The people who review a proposal and record their judgment. An IC memo, recommendation, vote, and final decision are separate records.",
  ],
  [
    "Decision lineage",
    "The questions, recommendations, votes, dissent, and conditions linked to a particular decision.",
  ],
  [
    "Work",
    "An assignment that keeps its objective, owner, deadline, plan, and completion checks when a session ends or a step needs to be retried.",
  ],
  [
    "Authority",
    "Permission to carry out a specific action on a particular version of a record. Centropy checks it again when the action runs.",
  ],
  [
    "Decision receipt",
    "A record of the proposal, the checks applied, and what happened when the action was attempted.",
  ],
  [
    "Completion proof",
    "Evidence that the agreed result was achieved. For example, a signed document that matches the required entity and version.",
  ],
  [
    "Activity",
    "Changes in the records you can access, grouped by what needs attention, what’s in progress, and what has been verified.",
  ],
  [
    "Bot",
    "A recurring responsibility or assignment with limits on what it can see, spend, and do. A bot can prepare an investment decision for people to review.",
  ],
]

export function Glossary() {
  const [query, change] = useState("")
  const filtered = terms.filter((term) => term.join(" ").toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <>
      <label className={s.search}>
        <Search size={18} />
        <input
          type="search"
          value={query}
          onChange={(e) => change(e.target.value)}
          aria-label="Search glossary"
          placeholder="Find a term"
        />
      </label>
      <div className={s.list}>
        {filtered.map(([term, body]) => (
          <section key={term}>
            <h2>{term}</h2>
            <p>{body}</p>
          </section>
        ))}
      </div>
      {!filtered.length && (
        <p role="status">
          No matching terms. <button onClick={() => change("")}>Clear search</button>
        </p>
      )}
    </>
  )
}

const checks = [
  ["Choose the workflow", "Name an owner, a reviewer, a deadline, and the result they expect."],
  [
    "Identify the sources",
    "Confirm who owns each record, which version counts, and how to handle conflicting evidence.",
  ],
  [
    "Test access",
    "Check what each person can see. Include a user from another firm and a direct link to a restricted record.",
  ],
  [
    "Trace a decision",
    "Follow a revised input through the model and committee papers. Keep the vote and its conditions separate.",
  ],
  [
    "Define approval rules",
    "List what a bot may read or draft. Identify who can approve changes and test a revoked permission.",
  ],
  [
    "Rehearse a failure",
    "Interrupt a request, then confirm the original assignment resumes without creating a duplicate action.",
  ],
  [
    "Verify the result",
    "Find the final record in the destination system and check it against the agreed completion criteria.",
  ],
  [
    "Confirm launch and rollback",
    "Check the deployed versions, the recovery plan, and remaining blockers with the release owner.",
  ],
]
export function Checklist() {
  const [done, mark] = useState<string[]>([])
  return (
    <section className={s.checklist}>
      <div>
        <span role="status">
          {done.length} of {checks.length} reviewed
        </span>
        <button onClick={() => mark([])} disabled={!done.length}>
          Reset
        </button>
      </div>
      <progress max={checks.length} value={done.length} aria-label="Review progress" />
      {checks.map(([title, body]) => (
        <label key={title}>
          <input
            type="checkbox"
            checked={done.includes(title)}
            onChange={(event) =>
              mark(event.target.checked ? [...done, title] : done.filter((t) => t !== title))
            }
          />
          <span>
            <strong>{title}</strong>
            {body}
          </span>
        </label>
      ))}
    </section>
  )
}

const steps = ["Evidence checks", "Review handoffs", "Result verification"]
const defaults = ["12", "15", "6", "90", "4", "20"]
export function Worksheet() {
  const [inputs, set] = useState(defaults)
  const numbers = inputs.map((v) => Number(v))
  const invalid = inputs.map(
    (v, i) =>
      v.trim() === "" ||
      !Number.isFinite(numbers[i]) ||
      numbers[i] < 0 ||
      numbers[i] > 1_000_000 ||
      (i % 2 === 0 && !Number.isInteger(numbers[i])),
  )
  function time(minutes: number) {
    return (minutes / 60).toLocaleString("en-US", { maximumFractionDigits: 2 }) + " h"
  }
  const totals = steps.map((_, i) => numbers[i * 2] * numbers[i * 2 + 1])
  return (
    <section className={s.worksheet}>
      <div className={s.heading}>
        <h2>Time per reporting period</h2>
        <button onClick={() => set(defaults)}>Restore example</button>
      </div>
      <p>Start with the example values below or enter your own. Nothing you enter leaves this page.</p>
      {steps.map((step, i) => (
        <div className={s.line} key={step}>
          <strong>{step}</strong>
          {["Cases", "Minutes each"].map((field, j) => {
            const k = 2 * i + j
            return (
              <label key={field}>
                {field}
                <input
                  type="number"
                  min="0"
                  max="1000000"
                  step={j ? "any" : 1}
                  inputMode={j ? "decimal" : "numeric"}
                  aria-label={step + " — " + field}
                  aria-invalid={invalid[k]}
                  value={inputs[k]}
                  onChange={(e) => set(inputs.map((v, n) => (k === n ? e.target.value : v)))}
                />
              </label>
            )
          })}
          <b>{invalid[i * 2] || invalid[i * 2 + 1] ? "—" : time(totals[i])}</b>
        </div>
      ))}
      <div className={s.total} aria-live="polite">
        {invalid.includes(true) ? (
          <p>Use values between 0 and 1,000,000. Cases must be whole numbers.</p>
        ) : (
          <>
            <span>
              Hands-on time <strong>{time(totals[0] + totals[2])}</strong>
            </span>
            <span>
              Waiting for review <strong>{time(totals[1])}</strong>
            </span>
            <span>
              Total case hours <strong>{time(totals.reduce((a, b) => a + b, 0))}</strong>
            </span>
          </>
        )}
      </div>
      <p>
        Each row multiplies cases by minutes per case. Waiting periods can overlap across deals. Total case
        hours include that waiting time and shouldn’t be used as staff hours or projected savings.
      </p>
    </section>
  )
}
