"use client"

import { lazy, Suspense, useState } from "react"
import type { PeWorldRootRef } from "../pe/contracts"

const OwnerOperations = lazy(() => import("./OwnerOperations"))

export function OwnerRecordsPanel(props: { workId?: string; root?: PeWorldRootRef }) {
  const [open, setOpen] = useState(false)
  return <details className="ct-record-controls" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Review owner operations</summary>
    {open && <Suspense fallback={<p role="status">Opening owner records…</p>}><OwnerOperations {...props} /></Suspense>}
  </details>
}
