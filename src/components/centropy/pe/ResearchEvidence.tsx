import evidence from "../../../../docs/centropy/capital-replay.json"
import trial from "../../../../docs/centropy/capital-fund-check.json"
import styles from "./CapitalReview.module.css"

const methods = { A: "Fixed rule", B: "Pooled", C: "Matched", D: "Recent rate", withoutRisk: "Without sector", withoutRegimeAndRisk: "Band only" }

export function ResearchEvidence() {
  const { historical, controlled, delayed, retrieval } = evidence
  return <section aria-label="Independent research">
    <h3>Independent research</h3>
    <p>Keep the matched-history challenger out of deployment. It improved on a controlled reversal and lost to a fixed rule in each of four historical market regimes.</p>
    <details><summary>Controlled reversal · {controlled.holdout} test decisions</summary>
      <p>A simulated event rate reverses, then returns. The matched method lowered Brier loss from {controlled.methods.A.brier.toFixed(4)} to {controlled.methods.C.brier.toFixed(4)}.
        The comparison remained inconclusive after the guard for multiple tests.</p>
    </details>
    <details><summary>Public markets · {historical.holdout} test months</summary>
      <p>Monthly industry choices from July 1927 through December 2025. The second half tests a fixed momentum rule against recalibration methods. The source contains revised history. These choices are separate from committee decisions.</p>
      <div className={styles.scroll}><table><thead><tr><th>Method</th><th>Brier</th><th>Regret (bps)</th><th>Worst 5% (bps)</th></tr></thead>
        <tbody>{Object.entries(historical.methods).map(([key,m]) => <tr key={key}>
          <td>{methods[key as keyof typeof methods]}</td><td>{m.brier.toFixed(4)}</td><td>{m.proxy.regretBps.toFixed(1)}</td><td>{m.proxy.worstFivePercentBps.toFixed(1)}</td>
        </tr>)}</tbody></table></div>
      <p>With an extra month before outcomes become available, matched loss rises to {delayed.methods.C.brier.toFixed(4)}. Loss measures prediction accuracy. Regret uses a one-unit exposure versus the industry average.</p>
      <div className={styles.scroll}><table><thead><tr><th>Regime</th><th>Months</th><th>Fixed loss</th><th>Matched loss</th></tr></thead>
        <tbody>{Object.entries(historical.byRegime).map(([regime,m]) => <tr key={regime}><td>{regime}</td><td>{m.count}</td><td>{m.brier.A.toFixed(4)}</td><td>{m.brier.C.toFixed(4)}</td></tr>)}</tbody></table></div>
      <p className={styles.note}>Kenneth French Data Library, 10 Industry Portfolios · {evidence.vintage}. Original deployment forecasts and original data releases were unavailable.</p>
    </details>
    <details><summary>Controlled portfolio · reservation and release</summary>
      <p>In a disposable fund model the original pair needed 9 units of leverage against a cap of 10. Reducing the cap to 8 tested whether the recommended alternative could actually be reserved.</p>
      <div className={styles.scroll}><table><thead><tr><th>Limit cut</th><th>Feasible sets</th><th>Choice</th><th>Worst value</th></tr></thead>
        <tbody>{trial.stress.map(row => <tr key={row.bps}><td>{row.bps/100}%</td><td>{row.feasible}</td><td>{row.selected.join(" + ")}</td><td>{row.worstValue}</td></tr>)}</tbody></table></div>
      <p>The reservation for {trial.reclear.selected.join(" + ")} matched the prediction. The application and an independent calculation returned {trial.reclear.worstValue} model units. Both test reservations were released. No external action or financial gain was recorded.</p>
    </details>
    <details><summary>Independent calculation and retrieval check</summary>
      <p>A separate calculation reconstructed the choices and scores. An isolated implementation matched {Object.values(retrieval.results).reduce((s,r) => s+r.verifiedPredictions,0).toLocaleString("en")} predictions, counting each method and timing variant. This checks reproducibility. No change was promoted.</p>
      <p className={styles.note}>Evaluation revision {evidence.evaluationLockSha256}</p></details>
  </section>
}
