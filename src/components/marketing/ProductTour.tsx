"use client"

import { lazy, Suspense, useEffect, useRef, useState } from "react"
import { Play } from "lucide-react"
import { DemoLink } from "./DemoLink"
import s from "./PrivateEquityPublicPage.module.css"

// Loading a marketing page should not start a film or download its backdrop.
const Film = lazy(() => import("./story/Film"))

export function ProductTour() {
  const [open, setOpen] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current
    if (!open || !element) return
    element.showModal()
    return () => element.close()
  }, [open])
  return (
    <>
      <button type="button" className={s.secondary} onClick={() => setOpen(true)} aria-haspopup="dialog">
        <Play size={13} fill="currentColor" />
        Watch the tour <span className={s.duration}>0:32</span>
      </button>
      <dialog
        ref={dialog}
        className={s.theater}
        aria-label="Project Northstar · Centropy tour"
        onCancel={(event) => {
          if (event.target === event.currentTarget) setOpen(false)
        }}
      >
        {open && (
          <Suspense
            fallback={
              <button type="button" onClick={() => setOpen(false)}>
                Opening tour… Cancel
              </button>
            }
          >
            <Film ask={() => <a href="/northstar#thread/0">Ask your own question in Northstar →</a>} close={() => setOpen(false)} action={<DemoLink />} />
          </Suspense>
        )}
      </dialog>
    </>
  )
}
