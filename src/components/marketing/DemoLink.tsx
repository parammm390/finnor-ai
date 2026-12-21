import { siteConfig } from "@/config/site"
import s from "./PrivateEquityPublicPage.module.css"

export function DemoLink() {
  return (
    <a className={s.primary} href={siteConfig.ctaLink}>
      Book a demo
    </a>
  )
}
