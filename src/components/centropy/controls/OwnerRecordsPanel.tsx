"use client"

import { lazy, Suspense, useState } from "react"
import type { PeWorldRootRef } from "../pe/contracts"

const OwnerOperations = lazy(() => import("./OwnerOperations"))

export function OwnerRecordsPanel(props: { workId?: string; root?: PeWorldRootRef }) {
  const [loaded, setLoaded] = useState(false)
  return <details className="ct-record-controls" onToggle={event => { if (event.currentTarget.open) setLoaded(true) }}>
    <summary>Review owner operations</summary>
    {loaded && <Suspense fallback={<p role="status">Opening owner records…</p>}><OwnerOperations {...props} /></Suspense>}
  </details>
}
