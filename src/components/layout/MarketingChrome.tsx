import { DemoLink } from "../marketing/DemoLink"
import type { ReactNode } from "react"
import { publicSiteName } from "@/config/public-metadata"
import { siteConfig } from "@/config/site"
import CentropyNavigation from "@/components/rebuild/CentropyNavigation"
import { CentropyMark } from "@/components/rebuild/CentropyMark"
import { productCategory } from "@/content/commercial-truth"
import { AskCentropy } from "@/components/marketing/AskCentropy"
import styles from "../marketing/PrivateEquityPublicPage.module.css"

const links = {
  Product: [
    ["Overview", "/product"],
    ["Bots", "/product#bots"],
    ["Capabilities", "/capabilities"],
    ["How it works", "/how-it-works"],
    ["Pricing", "/pricing"],
  ],
  Resources: [
    ["All resources", "/resources"],
    ["Glossary", "/resources/operating-glossary"],
    ["Handoff calculator", "/resources/operational-drag-estimator"],
    ["Deployment checklist", "/resources/deployment-readiness-checklist"],
    ["FAQ", "/faq"],
  ],
  Finnor: [
    ["Contact", "mailto:" + siteConfig.contactEmail],
    ["Trust and safety", "/trust-safety"],
    ["Privacy", "/privacy"],
    ["Terms", "/terms"],
    ["Sign in", "/centropy/login"],
  ],
}

export function MarketingChrome({ children, closing = true }: { children: ReactNode; closing?: boolean }) {
  return (
    <div className={styles.site}>
      <a href="#main" className={styles.skip}>
        Skip to content
      </a>
      <CentropyNavigation />
      <main id="main">
        {children}
        {closing && (
          <section className={styles.close}>
            <div className={styles.wrap}>
              <h2>
                See Centropy on a deal
                <br />
                like yours.
              </h2>
              <div className={styles.actions}>
                <DemoLink />
                <AskCentropy />
              </div>
            </div>
          </section>
        )}
      </main>
      <footer className={styles.footer}>
        <div className={styles.footerIntro}>
          <a href="/" aria-label={publicSiteName + " home"}>
            <CentropyMark />
            <span>{publicSiteName}</span>
          </a>
          <p>{productCategory}</p>
        </div>
        {Object.entries(links).map(([group, items]) => (
          <nav key={group} aria-label={group + " links"}>
            <strong>{group}</strong>
            {items.map(([text, url]) => (
              <a href={url} key={url}>
                {text}
              </a>
            ))}
          </nav>
        ))}
        <div className={styles.colophon}>
          <span>© {new Date().getFullYear()} Finnor</span>
          <a href={"mailto:" + siteConfig.contactEmail}>{siteConfig.contactEmail}</a>
        </div>
      </footer>
    </div>
  )
}
