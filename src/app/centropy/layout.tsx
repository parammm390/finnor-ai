import type { ReactNode } from "react"
import { Suspense } from "react"
import { CentropyAuthProvider } from "@/components/centropy/lib/centropy-auth"
import { CentropyHost } from "@/components/centropy/shell/CentropyHost"
import "@/components/centropy/shell/centropy-base.css"

export const metadata = { robots: { index: false, follow: false } }

export default function CentropyLayout({ children }: { children: ReactNode }) {
  return <CentropyAuthProvider><Suspense fallback={<div style={{ minHeight: "100vh", background: "#141414" }} />}><CentropyHost>{children}</CentropyHost></Suspense></CentropyAuthProvider>
}
