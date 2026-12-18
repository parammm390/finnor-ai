import { LoginForm } from "@/components/centropy/lib/LoginForm"

export const metadata = { title: { absolute: "Sign in — CENTROPY" } }

export default async function CentropyLoginPage({ searchParams }: { searchParams: Promise<{ desk?: string | string[] }> }) {
  return <LoginForm desk={(await searchParams).desk === "1"} />
}
