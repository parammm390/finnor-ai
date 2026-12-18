"use client"

// Phase 1.3: real Supabase email+password sign-in. Session storage/refresh is fully
// library-managed (supabaseBrowser client, persistSession+autoRefreshToken) — this
// component only calls signInWithPassword and reacts to the result.

import { useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { Lock } from "lucide-react"
import { getSupabaseBrowser } from "@/lib/centropy/supabase-browser"
import { waitForCentropySignOut } from "./centropy-auth"
import { userMessage } from "./user-message"
import "../shell/centropy.css"

export function LoginForm({ desk = false }: { desk?: boolean }) {
  const destination = desk ? "/centropy/desk" : "/centropy"
  const router = useRouter()
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [hydrated, setHydrated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const emailRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)

  // Password managers—and very fast users on a cold JavaScript load—can fill
  // these native controls before React attaches its change handlers. Reconcile
  // the actual DOM values once hydrated so a visibly complete form never stays
  // disabled with stale component state.
  useEffect(() => {
    if (emailRef.current?.value) setEmail(emailRef.current.value)
    if (passwordRef.current?.value) setPassword(passwordRef.current.value)
    setHydrated(true)
  }, [])

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault()
    if (busy) return
    // Read the native controls at the authority boundary. This also covers a
    // password manager or a very fast fill that lands before React state has
    // observed the input events during hydration.
    const submittedEmail = emailRef.current?.value.trim() ?? email.trim()
    const submittedPassword = passwordRef.current?.value ?? password
    if (!submittedEmail || !submittedPassword) return
    setBusy(true)
    setError(null)
    try {
      await waitForCentropySignOut()
      const supabaseBrowser = await getSupabaseBrowser()
      const { error: signInError } = await supabaseBrowser.auth.signInWithPassword({ email: submittedEmail, password: submittedPassword })
      if (signInError) throw signInError
      router.push(destination)
    } catch (cause) {
      setError(userMessage(cause, "CENTROPY sign-in is unavailable."))
    } finally {
      setBusy(false)
    }
  }

  if (process.env.NEXT_PUBLIC_FINNOR_AUTH_PROVIDER === "workos") {
    return (
      <main className="ct-sign-in">
        <div className="ct-sign-in__panel">
          <Lock size={20} aria-hidden />
          <h1>Sign in to Centropy</h1>
          <p>Continue to your private workspace.</p>
          <a className="ct-sign-in__primary" href={`/api/auth/sign-in?returnTo=${encodeURIComponent(destination)}`}>Continue to sign in</a>
        </div>
      </main>
    )
  }


  return (
    <main className="ct-sign-in">
      <div className="ct-sign-in__panel">
        <Lock size={20} aria-hidden />
        <h1>Sign in to Centropy</h1>
        <p>Open your private workspace.</p>
        <form onSubmit={submit}>
          <div>
            <label htmlFor="centropy-login-email">
              Email
            </label>
            <input
              id="centropy-login-email"
              ref={emailRef}
              type="email"
              autoComplete="username"
              required
              autoFocus
              value={email}
              onChange={(e) => setEmail(e.target.value)}

              placeholder="you@example.com"
            />
          </div>
          <div>
            <label htmlFor="centropy-login-password">
              Password
            </label>
            <input
              id="centropy-login-password"
              ref={passwordRef}
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}

              placeholder="••••••••"
            />
          </div>
          {error && <p className="ct-sign-in__error" role="alert">{error}</p>}
          <button
            type="submit"
            disabled={busy || !hydrated}
            className="ct-sign-in__primary"
          >
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
        <div className="ct-sign-in__links">
          <Link href="/centropy/reset-password">Forgot your password?</Link>
          <Link href="/centropy">Back to Centropy</Link>
        </div>
      </div>
    </main>
  )
}
