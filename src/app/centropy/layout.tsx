import type { Metadata } from "next"
import type { ReactNode } from "react"
import { Suspense } from "react"
import { CentropyAuthProvider } from "@/components/centropy/lib/centropy-auth"
import { CentropyHost } from "@/components/centropy/shell/CentropyHost"
import "@/components/centropy/shell/centropy-base.css"

export const metadata: Metadata = {
  icons: { apple: { url: "/centropy-180.png", sizes: "180x180", type: "image/png" } },
}

export default function CentropyLayout({ children }: { children: ReactNode }) {
  return <CentropyAuthProvider><Suspense fallback={<div style={{ minHeight: "100vh", background: "#141414" }} />}><CentropyHost>{children}</CentropyHost></Suspense></CentropyAuthProvider>
}
