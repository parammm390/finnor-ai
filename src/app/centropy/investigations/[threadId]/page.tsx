import type { Metadata } from "next"
import { InvestigationWorkspace } from "@/components/centropy/shell/InvestigationWorkspace"

export const metadata: Metadata = { title: { absolute: "Investigation — CENTROPY" } }

export default function InvestigationPage() { return <InvestigationWorkspace /> }
