import { BookOpen, Calculator, ClipboardCheck, ShieldCheck } from "lucide-react"
import { reviewPath } from "@/content/transaction-forecasts"
import { guideKeys, guidePath, guides } from "@/content/deal-guides"
import { MarketingChrome } from "../layout/MarketingChrome"
import { Checklist, Glossary, Worksheet } from "./Tools"
import s from "./PrivateEquityResource.module.css"

export type PrivateEquityResourceKind = "hub" | "glossary" | "drag" | "readiness" | "trust"

const pages = {
  hub: [
    "Resources for deal teams",
    "Compare software for your team, test a portfolio report or check a sample US deal. Download the examples and blank worksheets without signing in.",
  ],
  glossary: ["Operating glossary", "How Centropy describes the records, decisions, and work behind a deal."],
  drag: [
    "Handoff calculator",
    "How much time goes into checking evidence and waiting for decisions? Use one reporting period and count each case once per activity.",
  ],
  readiness: [
    "Deployment checklist",
    "Work through these questions with the people responsible for your first workflow. This planning checklist stays in this tab. Only a separate production review can clear the deployment.",
  ],
  trust: [
    "Trust and safety",
    "Your firm decides who can see a deal, what a bot can do, and when an action needs a human decision.",
  ],
}
const resources = [
  { key: "glossary", icon: BookOpen, href: "/resources/operating-glossary" },
  { key: "drag", icon: Calculator, href: "/resources/operational-drag-estimator" },
  { key: "readiness", icon: ClipboardCheck, href: "/resources/deployment-readiness-checklist" },
  { key: "trust", icon: ShieldCheck, href: "/trust-safety" },
] as const

const controls = [
  [
    "Your firm’s data",
    "The signed-in session identifies the firm. Opening a shared link still requires permission to see the record. Those checks apply to search results, linked files, and history too.",
  ],
  [
    "Evidence you can inspect",
    "A fact carries its source and the date it was checked. Missing records, old versions, and conflicting figures stay visible so a reviewer can decide what to rely on.",
  ],
  [
    "Permission to act",
    "Reading a document gives someone access to its contents. Changing a record requires a separate check against the exact action, destination, and version at the time of execution.",
  ],
  [
    "Limits on bots",
    "Each assignment sets the records a bot can use, its budget, and the work it can perform. A bot can prepare material for the committee. Investment decisions and votes belong to people.",
  ],
  [
    "Proof of completion",
    "A reply from a provider shows that it received a request. Centropy checks the resulting record against the agreed completion criteria and keeps unresolved attempts visible.",
  ],
  [
    "Deployment review",
    "Before activation, your firm and Finnor review data sources, access, recovery, retention, and the providers involved in your deployment. Bring specific requirements to that review.",
  ],
]

const nextGuide = {
  glossary: "memo",
  drag: "diligence",
  readiness: "verification",
  trust: "verification",
} as const

export function PrivateEquityResource({ kind }: { kind: PrivateEquityResourceKind }) {
  const [title, copy] = pages[kind]
  return (
    <MarketingChrome>
      <div className={s.page}>
        <header>
          {kind !== "hub" && kind !== "trust" && <a href="/resources">Resources</a>}
          <h1>{title}</h1>
          <p>{copy}</p>
        </header>
        {kind === "hub" && (
          <>
            <section className={s.guides}>
              <h2>Worked examples and templates</h2>
              <a href={reviewPath}>
                <h3>Deal forecasts in three SEC filings</h3>
                <p>Compare nine projection sets from KORE, Squarespace and Dun &amp; Bradstreet. Trace each estimate to the filing and the decision it informed.</p>
              </a>
              {guideKeys.map((key) => (
                <a key={key} href={guidePath(key)}>
                  <h3>{guides[key].title}</h3>
                  <p>{guides[key].description}</p>
                </a>
              ))}
            </section>
            <div className={s.library}>
              {resources.map(({ key, href, icon: Icon }) => (
                <a href={href} key={key}>
                  <Icon size={25} strokeWidth={1.5} />
                  <h2>{pages[key][0]}</h2>
                  <p>{pages[key][1].split(". ")[0].replace(/\.$/, "")}.</p>
                </a>
              ))}
            </div>
          </>
        )}
        {kind === "drag" && <Worksheet />}
        {kind === "glossary" && <Glossary />}
        {kind === "readiness" && <Checklist />}
        {kind === "trust" && (
          <div className={s.list}>
            {controls.map(([term, body]) => (
              <section key={term}>
                <h2>{term}</h2>
                <p>{body}</p>
              </section>
            ))}
          </div>
        )}
        {kind !== "hub" && (
          <a className={s.nextExample} href={guidePath(nextGuide[kind])}>
            {guides[nextGuide[kind]].question}
          </a>
        )}
      </div>
    </MarketingChrome>
  )
}
