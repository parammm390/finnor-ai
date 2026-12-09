import type { StandingSettlementView } from "../product/contracts"
import { exactCapitalAmount } from "./capital-formation-view"
import "./standing-settlement.css"

const label = (value: string) => value.replaceAll("_", " ").toLowerCase()
const readableTime = (value: string) => new Date(value).toLocaleString()

export function SettlementCommitments({ commitments }: { commitments: StandingSettlementView[] }) {
  if (!commitments.length) return null
  return <section className="ct-standing-settlement" aria-label="Standing settlement">
    <h4>Standing settlement</h4>
    {commitments.map(commitment => {
      const digits = new Intl.NumberFormat(undefined, { style: "currency", currency: commitment.currency })
        .resolvedOptions().maximumFractionDigits ?? 2
      const amount = (minor: string) => exactCapitalAmount(minor, digits, commitment.currency)
      const originalDeadline = new Date(commitment.originalDeadlineAt)
      return <article key={commitment.effectId}>
        <div className="ct-standing-settlement__heading">
          <strong>Portfolio rebate</strong>
          <span>{label(commitment.disposition)}</span>
        </div>
        <p>Original deadline <time dateTime={commitment.originalDeadlineAt} title={commitment.originalDeadlineAt}>{originalDeadline.toLocaleString()}</time></p>
        <p><strong>{amount(commitment.outstandingMinor)}</strong> outstanding of {amount(commitment.exposureMinor)}
          {commitment.outstandingAtDeadlineMinor !== null
            ? <> · {amount(commitment.outstandingAtDeadlineMinor)} outstanding at the deadline</> : null}</p>
        {commitment.stepFailure ? <p>{commitment.stepFailure}</p> : null}
        <details>
          <summary>Effect, attempts and independent readbacks</summary>
          <div className="ct-standing-settlement__proof">
            <small>Effect <code>{commitment.effectId}</code></small>
            <small>Authorized effect hash <code>{commitment.effectHash}</code></small>
            {commitment.materialEventId ? <small>Material event <code>{commitment.materialEventId}</code>
              {commitment.materialEventAt ? <> · {readableTime(commitment.materialEventAt)}</> : null}</small> : null}
            {commitment.approvedAt ? <small>Approved {readableTime(commitment.approvedAt)}</small> : null}
            <small>Original owner <code>{commitment.originalOwnerId}</code></small>
            {commitment.currentOwnerId !== commitment.originalOwnerId
              ? <small>Current owner <code>{commitment.currentOwnerId}</code></small> : null}
            {commitment.attempts.map(attempt => <small key={attempt.invocationId ?? attempt.attemptId}>
              Attempt {attempt.ordinal} · {label(attempt.outcome ?? "prepared")} · <code>{attempt.invocationId ?? attempt.attemptId}</code>
              <br />Operation <code>{attempt.operationId}</code>
              {attempt.requestMayHaveLeftAt ? <> · dispatch marked {readableTime(attempt.requestMayHaveLeftAt)}</> : null}
            </small>)}
            {commitment.readbacks.map(readback => <small key={`${readback.operationId}:${readback.checkedAt}:${readback.classification}`}>
              Independent readback · {label(readback.classification)} · <time dateTime={readback.checkedAt} title={readback.checkedAt}>{readableTime(readback.checkedAt)}</time>
              {typeof readback.evidence.observed?.postedCreditMinor === "string"
                ? <> · {amount(readback.evidence.observed.postedCreditMinor)} observed</> : null}
              {readback.evidence.mismatches?.length
                ? <> · Differences in {readback.evidence.mismatches.map(field => field.path).join(", ")}</> : null}
            </small>)}
            {commitment.settledAt ? <small>Settlement recorded {readableTime(commitment.settledAt)}</small> : null}
          </div>
        </details>
      </article>
    })}
  </section>
}
