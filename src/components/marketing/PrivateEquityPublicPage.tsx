import { Check, CircleDashed, FileSpreadsheet, FileText, LockKeyhole, Plus } from "lucide-react"
import { DEPLOYMENT_START_USD, faqItems, productPillars } from "@/content/commercial-truth"
import { MarketingChrome } from "../layout/MarketingChrome"
import { reviewPath } from "@/content/transaction-forecasts"
import { guidePath } from "@/content/deal-guides"
import { DemoLink } from "./DemoLink"
import { FieldGuides } from "./FieldGuides"
import { Bots, BotLink } from "./Bots"
import { DealPreview } from "./DealPreview"
import { Vista } from "./Vista"
import { ProductTour } from "./ProductTour"
import { Records } from "./Records"
import s from "./PrivateEquityPublicPage.module.css"

export type PrivateEquityPublicRoute =
  "home" | "product" | "capabilities" | "how-it-works" | "pricing" | "faq"

function Intro({ product = false }: { product?: boolean }) {
  return (
    <>
      <section className={s.intro}>
        <div>
          <h1>
            {product ? (
              <>One deal, from diligence<br /> to closing.</>
            ) : (
              <>The AI workspace for<br /> private equity teams.</>
            )}
          </h1>
          <p>
            {product
              ? "Centropy by FINNOR helps US private equity teams check a deal against its sources. Explore Project Northstar and see which conditions still stand between the team and closing."
              : "Finnor builds Centropy for US private equity teams. Analyze deals, track diligence requests, and draft investment memos with links to the source documents."}
          </p>
          <div className={s.actions}>
            <a className={s.primary} href="/northstar">Explore Northstar</a>
            <ProductTour />
          </div>
          <small className={s.sampleNote}>Fictional deal · No sign-in required</small>
        </div>
        <BotLink />
      </section>
      <div className={s.shore}>
        <Vista />
        <DealPreview disclosure="SYNTHETIC CONTRACT WALKTHROUGH · NOT LIVE ACTIVITY" />
      </div>
      <div className={s.follow}>
        <a className={s.exampleLink} href={guidePath(product ? "diligence" : "memo")}>
          {product ? "Reconcile the two customer reports" : "Read a worked investment committee memo"} →
        </a>
      </div>
    </>
  )
}

function UseCases() {
  return (
    <section className={s.section} id="workflow">
      <h2>
        From the data room
        <br />
        <span>to the investment committee.</span>
      </h2>
      <div className={s.features}>
        <a href="/product?view=customers#northstar">
          <div className={s.illustration}>
            <div className={s.extract}>
              <strong>Customer concentration</strong>
              <span>Top 10 accounts · Share of revenue</span>
              <div>
                <FileSpreadsheet size={16} />
                Cohorts.xlsx <b>32%</b>
              </div>
              <div>
                <FileSpreadsheet size={16} />
                Ledger.xlsx <b>35%</b>
              </div>
              <small>
                <CircleDashed size={14} /> Needs reconciliation
              </small>
            </div>
          </div>
          <h3>Catch conflicting numbers</h3>
          <p>
            Follow a figure back to the exact file and version. See both records when the numbers disagree.
          </p>
        </a>
        <a href="/product?view=committee#northstar">
          <div className={s.illustration}>
            <div className={s.memo}>
              <span>
                <FileText size={15} />
                Committee memo · Draft
              </span>
              <strong>Project Northstar</strong>
              <p>
                Year-end revenue reached <mark>$48.2M</mark>, up 18.1% from the prior year.
              </p>
              <div>
                <LockKeyhole size={14} />
                Awaiting committee review
              </div>
            </div>
          </div>
          <h3>Bring open questions to committee</h3>
          <p>
            Prepare a draft with the sources, assumptions, and outstanding risks beside it. Your committee
            records the decision.
          </p>
        </a>
      </div>
      <div className={s.actions}>
        <a className={s.exampleLink} href={guidePath("software")}>
          Compare diligence software with a 52-account sample ledger
        </a>
        <a className={s.exampleLink} href={guidePath("comparison")}>
          Compare private equity software by workflow
        </a>
        <a className={s.exampleLink} href={reviewPath}>
          Compare forecast revisions in three SEC filings
        </a>
      </div>
    </section>
  )
}

function Capabilities() {
  return (
    <>
      <header className={s.pageHead}>
        <h1>What Centropy can do</h1>
        <p>
          Start with a deal question. Trace the evidence, test an assumption, or assign the follow-up to
          someone on the team.
        </p>
        <ProductTour />
      </header>
      <section className={s.rows} aria-label="Capabilities">
        {productPillars.map(({ copy, name, verb }) => (
          <article key={name}>
            <h2>{name}</h2>
            <div>
              <h3>{verb}</h3>
              <p>{copy}</p>
              {name === "Company Brain" && (
                <a className={s.exampleLink} href={guidePath("monitoring")}>Try the 256-case portfolio reporting test</a>
              )}
              {name === "Underwriting" && (
                <a className={s.exampleLink} href={guidePath("earnings")}>Test an EBITDA add-back</a>
              )}
              {name === "Investment committee" && (
                <a className={s.exampleLink} href={guidePath("voting")}>Check a sample IC vote and its conditions</a>
              )}
            </div>
          </article>
        ))}
      </section>
      <Bots />
    </>
  )
}

const process = [
  [
    "Pick a workflow",
    "Walk us through one real task, like matching incoming documents to diligence requests. Identify the analyst responsible and the reviewer who can accept the result.",
  ],
  [
    "Connect the records",
    "Choose the source files and systems that count for that job. Define which fund, deal, and people each record belongs to and how you recognize a newer version.",
  ],
  [
    "Set approval rules",
    "Decide what a bot can read, what it can draft, and what needs review. Set deadlines, spending limits, and who should handle exceptions.",
  ],
  [
    "Test it together",
    "Run a sample with your team. Try an incomplete document, a revoked permission, and an interrupted request. Check both the result and the evidence behind it.",
  ],
  [
    "Activate the agreed scope",
    "Start after the access, reliability, and recovery checks pass. Verify what changed in the destination system and review any unfinished items with the team.",
  ],
]
function Deployment() {
  return (
    <>
      <header className={s.pageHead}>
        <h1>How Centropy fits your firm</h1>
        <p>
          Start with a single responsibility. Work with Finnor to decide which records to use, which actions
          require approval, and what counts as done.
        </p>
        <a className={s.secondary} href="/resources/deployment-readiness-checklist">
          Open the deployment checklist
        </a>
      </header>
      <section className={s.rows} aria-label="Deployment process">
        {process.map(([name, copy]) => (
          <article key={name}>
            <h2>{name}</h2>
            <p>{copy}</p>
          </article>
        ))}
      </section>
      <UseCases />
    </>
  )
}

function Pricing() {
  return (
    <>
      <header className={s.pageHead}>
        <h1>Pricing for your firm</h1>
        <p>
          We scope a deployment around the work you want Centropy to handle, the systems involved, and the
          reviews your team requires.
        </p>
      </header>
      <section className={s.price}>
        <div>
          <span>Production deployments start around</span>
          <h2>${DEPLOYMENT_START_USD.toLocaleString("en-US")}</h2>
          <p>
            Final pricing depends on the integrations, implementation, and ongoing support your firm needs.
          </p>
          <DemoLink />
        </div>
        <div>
          <h3>What we scope together</h3>
          {[
            "Deal data and source connections",
            "Diligence, underwriting, and committee workflows",
            "Access, human approvals, and bot assignments",
            "Testing, recovery, and rollout",
            "Onboarding and ongoing support",
          ].map((t) => (
            <p key={t}>
              <Check size={17} />
              {t}
            </p>
          ))}
        </div>
      </section>
      <FAQ preview />
    </>
  )
}

function FAQ({ preview = false }: { preview?: boolean }) {
  const items = preview ? [faqItems[0], faqItems[2], faqItems[6], faqItems[7], faqItems[8]] : faqItems
  return (
    <section className={s.faq}>
      <div>
        {preview ? (
          <>
            <h2>
              Questions about <br />
              Centropy
            </h2>
            <a href="/faq">See all questions</a>
          </>
        ) : (
          <h1>Frequently asked questions</h1>
        )}
      </div>
      <div>
        {items.map(({ question, answer }) => (
          <details key={question} id={question.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-$/, "")}>
            <summary>
              {question}
              <Plus size={18} />
            </summary>
            <p>{answer}</p>
            {question === faqItems[7].question && <a href="/trust-safety">Review access and approval rules →</a>}
          </details>
        ))}
      </div>
    </section>
  )
}

export default function PrivateEquityPublicPage({ route }: { route: PrivateEquityPublicRoute }) {
  return (
    <MarketingChrome>
      {route === "home" && (
        <>
          <Intro />
          <Bots />
          <UseCases />
          <FieldGuides />
          <FAQ preview />
        </>
      )}
      {route === "product" && (
        <>
          <Intro product />
          <Records />
          <Bots />
        </>
      )}
      {route === "capabilities" && <Capabilities />}
      {route === "how-it-works" && <Deployment />}
      {route === "pricing" && <Pricing />}
      {route === "faq" && <FAQ />}
    </MarketingChrome>
  )
}
