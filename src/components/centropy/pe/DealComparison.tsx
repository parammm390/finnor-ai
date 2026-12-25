"use client"

import Link from "next/link"
import { useEffect, useState } from "react"
import { useCompanyBrainProjection, useCompanyBrainRoots, useSemanticActivity } from "./use-pe-data"
import type { PeWorldRootRef } from "./contracts"
import { DealEvidence } from "./DealEvidence"
import styles from "./DealComparison.module.css"

type Deal = { root: PeWorldRootRef; label: string }
const maxDeals = 5

function DealSummary({ deal, remove }: { deal: Deal; remove: () => void }) {
  const { root, label } = deal
  const world = useCompanyBrainProjection(root)
  const changes = useSemanticActivity(root, 12)
  const record = world.data?.nodes.find(node => node.ref.type === "pe_deal" && node.ref.id === root.entityId)
  const id = root.entityId.slice(0, 8)
  const error = world.error || changes.error
  const ready = world.status === "ready" && changes.status === "ready"
  const activity = changes.data
  const latest = activity?.items.slice().sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))
  const work = world.data?.nodes.filter(node => node.ref.namespace === "core" && node.ref.type === "work" &&
    node.rootRefs.some(ref => ref.entityType === root.entityType && ref.entityId === root.entityId)) ?? []
  const issues = world.data?.nodes.filter(node => node.epistemicState === "CONFLICTING") ?? []
  return <article aria-label={label + " " + id} data-deal={root.entityId}>
    <header><strong>{record?.label ?? label}</strong><small>{id}</small></header>
    {error ? <p role="alert">{error}</p> : !ready ? <p role="status">Checking sources…</p>
      : !world.data || !record || !activity ? <p role="alert">The deal could not be confirmed.</p> : <>
        <p><b>{record.state?.replaceAll("_", " ") || "State unavailable"}</b> {world.data.nodes.length} records
          {world.data.bounds.truncated ? " (limited)" : ""}</p>
        {issues.length > 0 && <p>Conflicting records {issues.map(node => node.label).slice(0, 3).join(", ")}</p>}
        {world.truthState === "PARTIAL" || changes.truthState === "PARTIAL" ? <p>Some sources are incomplete.</p> : null}
        <small>Records as of {new Date(world.data.asOf).toLocaleString()}</small>
        {work.length > 0 && <div>
          <h3>Linked Work</h3>
          {work.slice(0, 3).map(node => <p key={node.ref.id}>
            <Link href={"/centropy/desk/work?workId=" + encodeURIComponent(node.ref.id)}>{node.label}</Link>
            <small>{node.state?.replaceAll("_", " ") ?? "State unavailable"}</small>
          </p>)}
          {work.length > 3 && <small>{work.length - 3} more in World</small>}
        </div>}
        <h3>Recent activity</h3>
        {latest?.length ? latest.slice(0, 3).map(item => <p key={item.id}>
          {item.change.label}<small><span className="ct-facts"><span>{item.bucket.replaceAll("_", " ")}</span><span>{new Date(item.occurredAt).toLocaleString()}</span></span></small>
        </p>) : <p>No recent changes returned.</p>}
        <small><span className="ct-facts"><span>{Math.min(3, activity.items.length)} of {activity.bounds.total} changes</span><span>checked {new Date(activity.asOf).toLocaleString()}</span></span></small>
        <DealEvidence key={world.data.asOf} root={root} subject={record.ref} />
        <Link href={"/centropy/world?" + new URLSearchParams({ root: JSON.stringify(root) })}>Open {record.label}</Link>
      </>}
    <footer><button type="button" onClick={() => { world.reload(); changes.reload() }}>Refresh</button>
      <button type="button" onClick={remove}>Remove</button></footer>
  </article>
}

export default function DealComparison() {
  const [filter, setFilter] = useState("")
  const [query, setQuery] = useState("")
  const [selection, setSelection] = useState<Deal[]>([])
  const roots = useCompanyBrainRoots(query, "pe_deal")
  useEffect(() => {
    const timer = setTimeout(() => setQuery(filter.trim()), 180)
    return () => clearTimeout(timer)
  }, [filter])
  const choices = new Map<string, Deal>()
  for (const item of roots.data ?? []) {
    const root = item.rootRefs.find(r => r.entityType === "pe_deal" && item.ref.type === "pe_deal" && item.ref.id === r.entityId)
    if (root) choices.set(root.entityId, { root, label: item.label })
  }
  const remove = (id: string) => setSelection(current => current.filter(d => d.root.entityId !== id))
  return <div className={styles.compare}>
    <label>Choose up to {maxDeals} deals {selection.length} selected
      <input type="search" maxLength={240} value={filter} onChange={event => setFilter(event.target.value)}
        placeholder="Filter by deal name" aria-label="Filter deals to compare" />
    </label>
    {roots.status === "loading" || query !== filter.trim() ? <p role="status">Looking up deals…</p>
      : roots.error ? <p role="alert">{roots.error} <button type="button" onClick={roots.reload}>Retry</button></p>
      : <div className={styles.options}>{Array.from(choices, ([id, deal]) => {
        const selected = selection.some(d => d.root.entityId === id)
        return <label key={id}><input type="checkbox" checked={selected} disabled={!selected && selection.length >= maxDeals}
          onChange={() => selected ? remove(id) : setSelection(current => [...current, deal])} />
          {deal.label} {id.slice(0, 8)}</label>
      })}{!choices.size && <p>No deals in these results.</p>}</div>}
    {roots.data?.length === 50 && <p>Showing deals from the first 50 matches. Refine the search for more.</p>}
    <div className={styles.grid}>{selection.map(deal => <DealSummary key={deal.root.entityId} deal={deal} remove={() => remove(deal.root.entityId)} />)}</div>
  </div>
}
