import type { IcDebtCapacityHandoff as Handoff } from "../../../../finnor-os/packages/private-equity/src/ic-types"

export function IcDebtCapacityHandoff({ item, caseId }: { item: Handoff; caseId: string }) {
  const money = (value: string) => {
    const [whole, fraction] = value.replace(/^-/, "").split(".")
    const sign = value.startsWith("-") ? "−" : ""
    return item.currency + " " + sign + new Intl.NumberFormat().format(BigInt(whole!)) + (fraction ? "." + fraction : "")
  }
  return <>
    <h3>Blocked Handed to Investment Committee</h3>
    <p>{item.priorProposedDebt === item.proposedDebt
      ? <>Proposed debt remains {money(item.proposedDebt)}.</>
      : <>Proposed debt changed from {money(item.priorProposedDebt)} to {money(item.proposedDebt)}.</>}
      {" "}Computed debt capacity is {money(item.debtCapacity)}; remaining headroom is {money(item.headroom)}.</p>
    <p>Proposed debt exceeds capacity on the amended basis. The earlier recommendation cannot be reused.
      There is no automatic recommendation or vote.</p>
    <details><summary>Check exact packet references</summary>
      <p><span className="ct-facts"><span>Case {caseId}</span><span>Packet {item.packetRevisionId}</span></span></p>
      <p><span className="ct-facts"><span>Earlier run {item.supersededRunId}</span><span>Amended run {item.amendedRunId}</span><span>Amendment {item.amendmentVersionId}</span></span></p>
    </details>
  </>
}
