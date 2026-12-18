import type { Metadata } from "next"
import { HomeWorkspace } from "@/components/centropy/shell/HomeWorkspace"

export const metadata: Metadata = { title: "Bots" }

export default function BotsPage() {
  return <HomeWorkspace />
}
