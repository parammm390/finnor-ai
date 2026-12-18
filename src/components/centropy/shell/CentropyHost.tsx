"use client"

import { usePathname } from "next/navigation"
import type { ReactNode } from "react"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { WorkspaceDraftProvider } from "./workspace-drafts"
import { WorkspaceInteractionProvider } from "./workspace-interaction"

function WorkspaceInteractionBoundary({ children }: { children: ReactNode }) {
  const scope = usePrivateRequestScope("centropy-interaction")
  // Pages own renderers. This persistent boundary carries only draft and focus
  // state, and discards it whenever the verified private scope changes or closes.
  return <WorkspaceInteractionProvider key={scope.key}
    isCurrent={() => scope.isCurrent(scope.key)}>{children}</WorkspaceInteractionProvider>
}

export function CentropyHost({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  if (pathname === "/centropy/login" || pathname === "/centropy/reset-password"
    || pathname === "/centropy/workforce" || pathname === "/centropy/desk" || pathname === "/centropy/desk/work") return children
  return <WorkspaceDraftProvider><WorkspaceInteractionBoundary>{children}</WorkspaceInteractionBoundary></WorkspaceDraftProvider>
}
