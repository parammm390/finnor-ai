"use client"

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react"
import { Download, X } from "lucide-react"

interface InstallPrompt extends Event {
  prompt(): Promise<unknown>
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>
}

const Installation = createContext<{
  installed: boolean
  prompt: InstallPrompt | null
  consume: () => void
}>({ installed: false, prompt: null, consume: () => {} })

// Chromium can offer installation before the user navigates to the Bots page.
// The prompt belongs to this document and may only be consumed once.
export function InstallProvider({ children }: { children: ReactNode }) {
  const [prompt, setPrompt] = useState<InstallPrompt | null>(null)
  const [installed, setInstalled] = useState(false)
  useEffect(() => {
    const standalone = window.matchMedia("(display-mode: standalone)")
    const installed = () => { setInstalled(true); setPrompt(null) }
    const offered = (event: Event) => {
      if (!("prompt" in event) || !("userChoice" in event)) return
      event.preventDefault()
      setPrompt(event as InstallPrompt)
    }
    if (standalone.matches || ("standalone" in navigator && navigator.standalone)) installed()
    window.addEventListener("beforeinstallprompt", offered)
    window.addEventListener("appinstalled", installed)
    return () => {
      window.removeEventListener("beforeinstallprompt", offered)
      window.removeEventListener("appinstalled", installed)
    }
  }, [])
  return <Installation.Provider value={{ installed, prompt, consume: () => setPrompt(null) }}>{children}</Installation.Provider>
}

export function InstallCentropy() {
  const { installed, prompt, consume } = useContext(Installation)
  const [busy, setBusy] = useState(false)
  const [requested, setRequested] = useState(false)
  const [guide, setGuide] = useState<"apple" | "android" | "desktop" | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  if (installed) return null

  function instructions() {
    const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
    setGuide(apple ? "apple" : /Android/.test(navigator.userAgent) ? "android" : "desktop")
    dialog.current?.showModal()
  }
  async function install() {
    if (busy) return
    if (!prompt) return instructions()
    consume()
    setBusy(true)
    try {
      await prompt.prompt()
      setRequested((await prompt.userChoice).outcome === "accepted")
    } catch {
      instructions()
    } finally {
      setBusy(false)
    }
  }

  return <>
    <button type="button" className="ct-swarm-install" disabled={busy} onClick={() => void install()} aria-label="Install Centropy">
      <Download size={16} aria-hidden />{requested ? "Requested" : "Install"}<span> Centropy</span>
    </button>
    <dialog className="ct-swarm-dialog ct-swarm-help" aria-labelledby="ct-install-heading" ref={dialog}>
      <header><h2 id="ct-install-heading">Install Centropy</h2>
        <button type="button" aria-label="Close installation guide" onClick={() => dialog.current?.close()}><X size={18} /></button>
      </header>
      {guide === "apple" ? <p>Open this page in Safari, tap <strong>Share</strong>, then <strong>Add to Home Screen</strong>. Turn on <strong>Open as Web App</strong> if shown and tap <strong>Add</strong>.</p> :
        guide === "android" ? <p>Open this page in Chrome. From the three-dot menu choose <strong>Add to Home screen</strong>, then <strong>Install</strong> if available.</p> :
        <p>In Chrome or Edge, use the install icon in the address bar or the browser’s <strong>Apps</strong> menu. In Safari on Mac, choose <strong>File → Add to Dock</strong>.</p>}
      <p>Open the secure site in a full browser if the option is missing. Your workspace still requires a connection and sign-in.</p>
    </dialog>
  </>
}
