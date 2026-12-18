"use client"
import { lazy, Suspense, useState } from "react"
import { MessageCircle } from "lucide-react"
import styles from "./PrivateEquityPublicPage.module.css"

const Concierge = lazy(() =>
  import("../ai-concierge/CentropyAIConcierge").then((m) => ({ default: m.CentropyAIConcierge })),
)

export function AskCentropy() {
  const [loaded, setLoaded] = useState(false)
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className={styles.secondary}
        aria-haspopup="dialog"
        onClick={() => {
          setLoaded(true)
          setOpen(true)
        }}
      >
        <MessageCircle size={16} />
        Ask Centropy
      </button>
      {loaded && (
        <Suspense fallback={<span role="status">Opening chat…</span>}>
          <Concierge open={open} onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  )
}
