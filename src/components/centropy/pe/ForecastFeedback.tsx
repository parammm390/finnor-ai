"use client"

import { useEffect, useState } from "react"
import { centropyGet } from "../lib/api"

type History = { cut: string; audit: { rows: { id: string; risk: string; regime: string; p: number; result: { marginBps: number } | null }[] } }
type Draft = { risk?: unknown; regime?: unknown; probabilityTargetBeatsBenchmark?: unknown }

// Reads never edit the draft, pre-select an alternative or attest for the voter.
export function ForecastFeedback({ forecast }: { forecast: Draft }) {
  const [history, setHistory] = useState<History | null>()
  useEffect(() => {
    const abort = new AbortController()
    void centropyGet<History>("private-equity/ic/learning", undefined, abort.signal)
      .then(h => { if (!abort.signal.aborted) setHistory(h) })
      .catch(() => { if (!abort.signal.aborted) setHistory(null) })
    return () => abort.abort()
  }, [])
  const p = forecast.probabilityTargetBeatsBenchmark
  if (!history) return <p role="status">{history === null ? "Prior forecasts are unavailable." : "Checking prior forecasts…"}</p>
  if (typeof p !== "number" || p < 0 || p > 1 || !forecast.risk || !forecast.regime)
    return <p>Enter a probability from 0 to 1, market regime and risk to compare similar decisions. Enter 100 basis points for 1%.</p>
  const group = history.audit.rows.filter(r => r.risk === forecast.risk && r.regime === forecast.regime
    && Math.min(4,Math.floor(r.p*5)) === Math.min(4,Math.floor(p*5)))
  const resolved = group.filter(r => r.result)
  const hits = resolved.filter(r => r.result!.marginBps > 0).length
  if (!resolved.length) return <p>No comparable scored forecasts in the latest review. Your probability remains unchanged.</p>
  return <aside aria-label="Prior decisions">
    <strong>Prior decisions in this probability band</strong>
    <p>{hits} of {resolved.length} comparable targets beat their benchmark. {group.length-resolved.length} unresolved.
      Depending on the missing results, the full success rate could be {(100*hits/group.length).toFixed(1)}% to {(100*(hits+group.length-resolved.length)/group.length).toFixed(1)}%.</p>
    <p>Check whether the earlier misses undermine the critical assumption. This comparison leaves your forecast and the vote unchanged.</p>
    <details><summary>Decision references</summary>{resolved.map(row => <p key={row.id}>{row.id} · {row.result!.marginBps} bps vs benchmark</p>)}</details>
  </aside>
}
