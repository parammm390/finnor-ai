import type { Metadata } from "next"
import { HomeWorkspace } from "@/components/centropy/shell/HomeWorkspace"

export const metadata: Metadata = {
  title: { absolute: "CENTROPY" },
  description: "Persistent private equity Investigations, governed Work, and institutional analysis.",
}

export default function CentropyPage() { return <HomeWorkspace /> }
