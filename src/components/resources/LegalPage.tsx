import type { ReactNode } from "react"
import { MarketingChrome } from "../layout/MarketingChrome"
import styles from "./LegalPage.module.css"

export function LegalPage({ children }: { children: ReactNode }) {
  return <MarketingChrome closing={false}>{children}</MarketingChrome>
}

export { styles as legalStyles }
