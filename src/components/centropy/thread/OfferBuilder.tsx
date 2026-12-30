"use client"

import { useState } from "react"
import { bundles, parsePurchases } from "../../../../finnor-os/packages/shared-types/src/venture-bundles"

// Five actual Find a Tender awards. Never mix the example with owner records.
const sample = [
  "Forestry and Land Scotland | FLS-0071-FW Responsive Chainsaw Operations, Arboriculture Work & Dangerous Tree Surveys",
  "London Borough Of Islington | Tree works operations",
  "Valleys to Coast | CCR00165 Provision of Tree Management Services",
  "London Borough of Haringey - Parks and Leisure | Tree Maintenance - Reactive - Other Sites",
  "The Guinness Partnership Ltd | Grounds Maintenance Services & Tree Works",
].join("\n")

export function OfferBuilder() {
  const [text, setText] = useState("")
  const [threshold, setThreshold] = useState(2)
  const [error, setError] = useState(false)
  const [offers, setOffers] = useState<ReturnType<typeof bundles> | null>(null)
  const [selected, setSelected] = useState(0)
  const offer = offers?.[selected]

  function change(value: string) {
    setText(value)
    setError(false)
    setOffers(null)
    setSelected(0)
  }
  function scan(input: string, min: number) {
    change(input)
    try { setOffers(bundles(parsePurchases(input), [], min)) }
    catch { setError(true) }
  }

  return <details className="ct-offer-builder">
    <summary>Explore new offers from purchases</summary>
    <p>Find two jobs that buyers purchase separately. This scratchpad runs locally and clears when the view closes. It never submits evidence or changes the objective.</p>
    <label>Paste two columns, buyer and purchase title, without a header
      <textarea rows={4} maxLength={1500000} spellCheck={false} value={text} placeholder={"Buyer name | What they bought"}
        onChange={event => change(event.target.value)} />
    </label>
    <label>Minimum separate buyers per job
      <select value={threshold} onChange={event => {
        const min = Number(event.target.value)
        setThreshold(min)
        if (text.trim()) scan(text, min)
      }}>
        {[2,3,4,5].map(n => <option key={n} value={n}>{n}</option>)}
      </select>
    </label>
    <button type="button" disabled={!text.trim()} onClick={() => scan(text, threshold)}>Find offers</button>
    {text ? <button type="button" onClick={() => change("")}>Clear</button> :
      <button type="button" onClick={() => { setThreshold(2); scan(sample, 2) }}>Try five public purchases</button>}
    {text === sample && <p>UK Find a Tender notices 000332, 002880, 013568, 001196 and 008822 from 2025. Contains public sector information licensed under the <a href="https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/" target="_blank" rel="noopener noreferrer">Open Government Licence v3.0</a>.</p>}
    {error && <p role="alert">Use two columns separated by a tab or vertical bar. Limit the input to 5,000 rows, buyer names to 360 characters and titles to 260.</p>}
    <div aria-live="polite">
      {offers && !offers.length && <p>No combination has enough buyers on both sides.</p>}
      {offers && offer && <>
        <label>Research hypotheses · {offers.length}
          <select value={selected} onChange={event => setSelected(Number(event.target.value))}>
            {offers.map((o,i) => <option key={o.title} value={i}>{o.title}</option>)}
          </select>
        </label>
        <p><strong>{offer.joint.length ? "Check the incumbent" : "Unverified offer"}</strong> · {offer.product}</p>
        <p>{offer.test}</p>
        <p>{offer.stop}</p>
        <details key={offer.title}>
          <summary>Check the source titles · {offer.u} and {offer.v} separate buyers</summary>
          <p>Matching words may describe unrelated assets. Buyers appearing on both sides do not count toward either minimum.</p>
          {[offer.one, offer.two, offer.joint].map((rows, i) => rows.length > 0 && <div key={i}>
            <strong>{[offer.first, offer.second, "Already combined"][i]} · {rows.length} titles</strong>
            <ul>{rows.slice(0, 8).map((r,j) => <li key={j}>{r.buyer} · {r.title}</li>)}</ul>
            {rows.length > 8 && <p>Showing the first eight titles.</p>}
          </div>)}
        </details>
      </>}
    </div>
  </details>
}
