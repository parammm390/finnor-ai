"use client"

import { usePathname } from "next/navigation"
import type { ReactNode } from "react"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { WorkspaceInteractionProvider } from "./workspace-interaction"

export function CentropyHost({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const scope = usePrivateRequestScope("centropy-interaction")
  const workspaceRoute = pathname !== "/centropy/login" && pathname !== "/centropy/reset-password"
    && pathname !== "/centropy/workforce" && pathname !== "/centropy/desk" && pathname !== "/centropy/desk/work"
  // Pages own renderers. This persistent boundary carries only draft and focus
  // state, and discards it whenever the verified private scope changes or closes.
  return <WorkspaceInteractionProvider key={`${scope.key}:${workspaceRoute ? "workspace" : pathname}`}
    isCurrent={() => workspaceRoute && scope.isCurrent(scope.key)}>{children}</WorkspaceInteractionProvider>
}
