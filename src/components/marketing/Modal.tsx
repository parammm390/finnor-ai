"use client"
import { useEffect, useRef, type ReactNode } from "react"
import { X } from "lucide-react"
import s from "./PrivateEquityPublicPage.module.css"

export function Modal({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean
  onClose: () => void
  title: string
  children: ReactNode
}) {
  const modal = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = modal.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    if (!open && dialog.open) dialog.close()
    return () => dialog.close()
  }, [open])
  return (
    <dialog
      ref={modal}
      className={s.modal}
      aria-label={title}
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div>
        <div className={s.modalTitle}>
          <strong>{title}</strong>
          <button type="button" onClick={onClose} aria-label="Close">
            <X size={19} />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}
