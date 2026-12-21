"use client"

import { useRef, useState, type FormEvent } from "react"
import { ChevronDown, MailCheck } from "lucide-react"
import { siteConfig } from "@/config/site"
import s from "./request.module.css"

const fields = [
  ["firstName", "First name", "given-name", 55],
  ["lastName", "Last name", "family-name", 55],
  ["email", "Work email", "email", 180],
  ["company", "Company name", "organization", 150],
  ["title", "Job title", "organization-title", 100],
] as const

export function RequestForm() {
  const lock = useRef(false)
  const [status, setStatus] = useState<"idle" | "busy" | "received" | "error">("idle")
  const busy = status === "busy"
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (lock.current) return
    const values = new FormData(e.currentTarget)
    const value = (key: string) => String(values.get(key) ?? "").trim()
    const body = new FormData()
    body.set("name", value("firstName") + " " + value("lastName"))
    body.set("email", value("email"))
    body.set("company", value("company"))
    body.set("workflow", ["Centropy demo request", value("title"), value("topic")].join(" · "))
    body.set("website_url", value("website_url"))
    lock.current = true
    setStatus("busy")
    try {
      const response = await fetch("/api/contact", {
        method: "POST",
        body,
        redirect: "error",
        signal: AbortSignal.timeout(22000),
      })
      if (!response.ok || (await response.json()).success !== true) throw Error("Request unconfirmed")
      setStatus("received")
    } catch {
      setStatus("error")
    } finally {
      lock.current = false
    }
  }
  if (status === "received")
    return (
      <div className={s.paper} role="status">
        <MailCheck size={34} color="#17644a" />
        <h2>We received your request.</h2>
        <p>Finnor AI will follow up by email to arrange a time.</p>
        <a href="/product#northstar">Explore Project Northstar</a>
      </div>
    )
  return (
    <form onSubmit={submit} className={s.paper} aria-label="Request a Centropy demo" aria-busy={busy}>
      <h2>Book a demo</h2>
      <div className={s.fields}>
        {fields.map(([name, label, auto, limit]) => (
          <label key={name} className={name === "email" ? s.wide : undefined}>
            {label}
            <input
              type={name === "email" ? "email" : "text"}
              name={name}
              maxLength={limit}
              readOnly={busy}
              autoComplete={auto}
              pattern={name === "email" ? ".+@.+[.].+" : ".*\\S.*"}
              required
            />
          </label>
        ))}
        <label className={s.wide}>
          <span>
            What should we cover? <small>Optional</small>
          </span>
          <span className={s.select}>
            <select name="topic" defaultValue="Overview" disabled={busy}>
              <option value="Overview">Give me an overview</option>
              {[
                "Deal screening",
                "Diligence and customer risk",
                "Investment memos",
                "Closing conditions",
                "Security and deployment",
              ].map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
            <ChevronDown size={17} aria-hidden="true" />
          </span>
        </label>
      </div>
      <label hidden>
        Leave blank
        <input name="website_url" tabIndex={-1} autoComplete="off" />
      </label>
      {status === "error" && (
        <p role="alert">
          We couldn’t confirm your request. Try again or email{" "}
          <a href={"mailto:" + siteConfig.contactEmail}>{siteConfig.contactEmail}</a>.
        </p>
      )}
      <button disabled={busy} type="submit">
        {busy ? "Sending request…" : "Request a demo"}
      </button>
      <p>
        Finnor AI will use these details to arrange your demo. <a href="/privacy">Privacy policy</a>
      </p>
    </form>
  )
}
