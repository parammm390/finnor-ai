"use client"

// Phase 7 (§7.9, frontend engineering bar): every major authenticated view needs an
// error boundary. This is the CENTROPY route's — a real, uncaught render error anywhere
// under /centropy lands here instead of a blank white screen, with a real reload path.

import { useEffect } from "react"

export default function CentropyError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("[centropy]", error)
  }, [error])

  return <main className="ct-app ct-page-error">
    <h1>Centropy couldn’t load this page.</h1>
    <button type="button" onClick={reset}>Reload page</button>
  </main>
}
