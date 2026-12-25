"use client"

import { useState } from "react"
import { formatDocumentAmount, type CheckedDocumentValuation } from "../../../../finnor-os/packages/shared-types/src/document-financial-review"
import { blankTerms, priceSensitivity, type Terms } from "./price-sensitivity"
import "./price-sensitivity.css"

export function PriceSensitivity({ valuation, scope }: { valuation?: CheckedDocumentValuation; scope: string }) {
  const [terms, setTerms] = useState<Terms>(blankTerms)
  const result = priceSensitivity(terms, valuation)
  const unit = valuation?.currency ?? terms.currency.trim().toUpperCase()
  const money = (value: string) => formatDocumentAmount(value, unit)
  const funding = valuation?.funding.status === "calculated" ? valuation.funding : null
  const field = (key: Exclude<keyof Terms, "sponsorOnly">, label: string) =>
    <label>{label}<input type="text" autoComplete="off" spellCheck={false}
      inputMode={key === "currency" || key === "debt" ? "text" : "decimal"}
      maxLength={key === "currency" ? 3 : 38} value={terms[key]}
      onChange={event => setTerms({ ...terms, [key]: event.target.value })} /></label>
  return <details className="ct-price">
    <summary>Stress-test price and funding</summary>
    <div className="ct-price__body">
      <strong>{scope}</strong>
      <p>{valuation ? `Uses the displayed ${unit} cases at ${valuation.entryMultiple}×. Reconcile the sources before relying on either case.`
        : "Enter a hypothetical downside. A customer’s revenue share alone cannot tell us the EBITDA at risk."}</p>
      <p>Use whole currency units with up to four decimal places. No commas or abbreviations. Inputs stay here until reset or you leave this result.</p>
      <div className="ct-price__fields">
        {!valuation && <>
          {field("currency", "Currency code")}
          {field("multiple", "Entry multiple (×)")}
          {field("base", "Annual EBITDA")}
          {field("loss", "Annual EBITDA at risk")}
        </>}
        {field("asking", "Asking enterprise value")}
        {field("budget", "Sponsor cash limit")}
        {!funding && <>
          {field("debt", "Net debt (negative for net cash)")}
          {field("fees", "Transaction fees")}
        </>}
      </div>
      {funding && <p>Net debt {money(funding.netDebt)} · Fees {money(funding.fees)}</p>}
      <label className="ct-price__check"><input type="checkbox" checked={terms.sponsorOnly}
        onChange={event => setTerms({ ...terms, sponsorOnly: event.target.checked })} />
        Sponsor funds all equity and fees. No rollover, new financing or other adjustments.</label>
      <div className="ct-price__result" role="status" aria-atomic="true">
        {result.status === "calculated" ? <>
          <strong>{result.reduction === "0" ? "The ask fits both limits under these assumptions."
            : "The ask exceeds the tighter limit by " + money(result.reduction) + "."}</strong>
          {result.reduction !== "0" && <p>
            {result.usefulCashIncrease === "0"
              ? "More sponsor cash alone cannot lift the price ceiling."
              : <>Increasing the cash limit by {money(result.usefulCashIncrease)} to {money(result.cashAtSupportedPrice)} would
                {result.downsideGap === "0" ? " cover the ask within the lower case."
                  : <> support a price of {money(result.priceWithMoreCash)}. The remaining {money(result.downsideGap)} gap would still require a lower price or stronger earnings evidence.</>}</>}
          </p>}
          <dl>
            {[
              ["Lower enterprise value", result.low], ["Higher enterprise value", result.high],
              ["Value at risk between cases", result.spread], ["Equity price at ask", result.equity],
              ["Sponsor cash at ask", result.cash], ["Cash headroom at ask", result.headroom],
              ["Funding limit on price", result.fundingLimit], ["Conditional price ceiling", result.ceiling],
              ["Cash needed at ceiling", result.cashAtCeiling],
            ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{money(value!)}</dd></div>)}
          </dl>
          <p>{result.binding} {result.binding === "Both constraints" ? "set" : "sets"} the ceiling. Use the lower of downside enterprise value and cash limit plus net debt less fees. Cash at ask equals price less net debt plus fees.</p>
          {result.downsideGap !== "0" && <>
            <strong>What would justify the full ask?</strong>
            <p>The ask needs {money(result.downsideGap)} of value beyond the lower case. At {valuation?.entryMultiple ?? terms.multiple}×,
              verify EBITDA of at least {money(result.minimumEbitda)}, up {money(result.earningsShortfall)} from the lower case.
              Both figures round up to four decimal places.</p>
            <p>{result.aboveHigh
              ? "Even the higher case falls short. Require new earnings evidence or revisit the price."
              : "Check the earnings bridge against signed contracts and recurring costs before relying on the higher case."}</p>
            <p>{result.cashShortfall === "0"
              ? "Current cash covers the ask and fees. The earnings gap remains."
              : <>Even with that evidence, the sponsor would still need {money(result.cashShortfall)} more cash for the full ask and fees.</>}</p>
          </>}
          <p>Internal scenario only. Closing checks and investment approvals remain separate. No offer has been made.</p>
        </> : <p>{result.reason}</p>}
      </div>
      <button type="button" className="ct-price__reset" onClick={() => setTerms(blankTerms)}>Reset assumptions</button>
    </div>
  </details>
}
