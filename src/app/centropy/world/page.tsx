import type { Metadata } from "next"
import { WorldWorkspace } from "@/components/centropy/shell/WorldWorkspace"

export const metadata: Metadata = { title: { absolute: "WORLD — CENTROPY" } }

export default function WorldPage() { return <WorldWorkspace /> }
