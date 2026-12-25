import Link from "next/link"
import { ArrowRight, LockKeyhole } from "lucide-react"

export function LoadingWorkspace() {
  return <div className="ct-auth-state" role="status">Loading workspace…</div>
}

export function SignedOutWorkspace() {
  return <div className="ct-auth-state">
    <LockKeyhole size={25} />
    <h1>Sign in to Centropy</h1>
    <Link href="/centropy/login">Sign in <ArrowRight size={16} /></Link>
  </div>
}
