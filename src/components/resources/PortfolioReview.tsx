"use client"

import { useMemo, useRef, useState } from "react"
import { filePath } from "./example-data"
import { examples, maxReviewBytes, responseSheet, reviewResponse, type Review } from "./portfolio-review"
import { portfolioCase, type Choice } from "./portfolio-cases"
import s from "./DealGuide.module.css"
import c from "./PortfolioReview.module.css"

const gap = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", maximumFractionDigits: 0, signDisplay: "exceptZero",
})

export function PortfolioReview({ choose }: { choose: (values: Choice[]) => void }) {
  const [review, setReview] = useState<Review | null>(null)
  const template = useMemo(responseSheet, [])
  const input = useRef<HTMLInputElement>(null)
  const revision = useRef(0)
  async function score(file?: File) {
    const request = ++revision.current
    setReview(null)
    if (!file) return
    if (file.size > maxReviewBytes) return setReview({ error: "Use a response of at most 256 KiB." })
    try {
      const bytes = await file.arrayBuffer()
      if (request !== revision.current) return
      setReview(reviewResponse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)))
    } catch {
      if (request === revision.current) setReview({ error: "Could not read the file. Use a UTF-8 CSV." })
    }
  }
  return (
    <>
      <section id="subtotals">
        <h2>Can four subtotals match when every company is wrong?</h2>
        <p>
          Yes. In two of the 81 complete synthetic reports, all four company figures differ from their ledgers
          by $100,000 each. The portfolio still totals $12 million. Each pair below contains one overstatement
          and one understatement. The absolute differences sum to $400,000. This measures discrepancies, not a loss.
        </p>
        <p>
          Check Aster with Birch ($7 million) and Clover with Dune ($5 million). Regroup Aster with Clover
          ($5.7 million) and Birch with Dune ($6.3 million). All four pairs match the underlying ledger subtotals.
          Pairing Aster with Dune instead would expose a $200,000 difference.
        </p>
        <div className={c.examples}>
          {examples.map(({ id, selected }) => (
            <div key={id} className={c.example} id={id}>
              <h3><a href={"#" + id}>Case {id}</a></h3>
              <p>Reported minus ledger · USD</p>
              <dl>
                {portfolioCase(selected).rows.map(r => (
                  <div key={r.id}><dt>{r.id}</dt><dd>{r.gap === null ? "Missing" : gap.format(r.gap * 1000)}</dd></div>
                ))}
              </dl>
              <button type="button" onClick={() => {
                choose(selected)
                const simulator = document.getElementById("simulator")
                simulator?.focus({ preventScroll: true })
                simulator?.scrollIntoView({ block: "start" })
              }}>Load {id} in the simulator</button>
            </div>
          ))}
        </div>
        <p>
          Of the 80 complete reports with an error, checking only the grand total misses 18.
          Checking the first two pairs misses eight. Checking all four pairs misses only C106 and C151.
          Reconciling each company catches all 80. Hold the 175 incomplete reports separately.
        </p>
        <p className={s.note}>
          These counts come from the equally weighted synthetic cases in the <a href="#files">Cypress files</a>.
          They do not estimate real error rates or measure any named product.
        </p>
      </section>
      <section id="grade" className={s.check}>
        <h2>Grade a candidate’s 256 responses</h2>
        <p>
          Give the candidate the <a href={filePath("Cypress-ledgers.csv")}>ledgers</a>, the{" "}
          <a href={filePath("Cypress-reports.csv")}>reports</a> and the blank response template.
          Withhold the answer key until you receive the completed CSV. One point requires the correct status,
          both totals and all four company differences.
        </p>
        <div className={s.actions}>
          <a download="Cypress-response.csv" href={template}>Download blank response template</a>
        </div>
        <details className={c.rules}>
          <summary>How to fill the template</summary>
          <p>
            Keep every heading and case ID. Use Exact match, Total differs, Offsetting errors or Incomplete.
            Use integers in USD thousands without separators. Subtract each ledger from its report, then sum the
            absolute differences. For an incomplete report leave both totals and each missing difference blank.
            Include every available company difference. Enter zero only for a match.
          </p>
        </details>
        <p id="trial-note">Use only the synthetic test. Your browser checks this file locally. Do not select client data.</p>
        <label className={c.load}>
          Candidate response · UTF-8 CSV up to 256 KiB
          <input type="file" accept=".csv,text/csv" aria-describedby="trial-note" ref={input}
            onChange={event => void score(event.currentTarget.files?.[0])} />
        </label>
        <button type="button" onClick={() => {
          if (input.current) input.current.value = ""
          void score()
        }}>Clear response</button>
        <div role="status" aria-live="polite">
          {review && ("error" in review ? <p>No score. {review.error}</p> : (
            <div className={s.result}>
              <strong>{review.matched} of 256 fully correct</strong>
              <span>Incorrect rows include {review.missedOffsets} of 18 offsetting cases
                and {review.missedPartial} of 175 incomplete cases.</span>
              <span>These results apply only to this synthetic exercise.</span>
            </div>
          ))}
        </div>
        {review && "issues" in review && review.issues.length > 0 && (
          <details className={c.rules}>
            <summary>Review {review.issues.length} incorrect {review.issues.length === 1 ? "row" : "rows"}</summary>
            <ul>
              {review.issues.map(({ id, errors }) => <li key={id}><strong>{id}</strong> · {errors.join(", ")}</li>)}
            </ul>
          </details>
        )}
      </section>
    </>
  )
}
