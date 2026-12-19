import { siteConfig } from "@/config/site"
import s from "./PrivateEquityPublicPage.module.css"

export function DemoLink() {
  return (
    <a className={s.primary} target="_blank" rel="noopener noreferrer" href={siteConfig.calendlyLink}>
      Book a demo
    </a>
  )
}
