import { notFound } from "next/navigation"
import { publicMetadata } from "@/config/public-metadata"
import { PageIdentity } from "@/components/marketing/PageIdentity"
import { MarketingChrome } from "@/components/layout/MarketingChrome"
import { ForecastCheck } from "@/components/resources/ForecastCheck"
import { EarningsCheck } from "@/components/resources/EarningsCheck"
import { ProductSources, MonitoringFiles } from "@/components/resources/BuyerEvidence"
import { TrialScorecard } from "@/components/resources/TrialScorecard"
import { PortfolioTest } from "@/components/resources/PortfolioTest"
import { filePath } from "@/components/resources/example-data"
import { reviewPath } from "@/content/transaction-forecasts"
import { guideKeys, guidePath, guides } from "@/content/deal-guides"
import { siteConfig } from "@/config/site"
import s from "@/components/resources/DealGuide.module.css"

export const dynamicParams = false

export function generateStaticParams() {
  return guideKeys.map((key) => ({ guide: guides[key].slug }))
}

type Props = { params: Promise<{ guide: string }> }

function resolveGuide(slug: string) {
  const key = guideKeys.find((candidate) => guides[candidate].slug === slug)
  if (!key) notFound()
  const guide = guides[key]
  return { key, guide, metadata: publicMetadata(guidePath(key), guide.title, guide.description) }
}

export async function generateMetadata({ params }: Props) {
  return resolveGuide((await params).guide).metadata
}

export default async function GuidePage({ params }: Props) {
  const { guide, metadata, key } = resolveGuide((await params).guide)
  const example = filePath(guide.slug + "-example.csv")
  const worksheet = filePath(guide.slug + "-worksheet.csv")
  return (
    <>
      <PageIdentity metadata={metadata} />
      <MarketingChrome>
        <article data-guide={key} className={s.article}>
          <header>
            <a href="/resources">Deal team resources</a>
            <h1>{guide.question}</h1>
            <p>{guide.answer}</p>
          </header>
          <nav aria-label="On this page" className={s.actions}>
            {key === "comparison" && <><a href="#products">Compare 11 options</a><a href="#scorecard">Scorecard</a></>}
            {key === "monitoring" && <><a href="#files">256 test cases</a><a href="#simulator">Try a case</a></>}
            <a href="#evidence">Source records</a>
            {key === "software" && <a href="#trial">Vendor test files</a>}
            {key === "earnings" && <a href="#sensitivity">EBITDA calculator</a>}
            <a href="#method">Method</a>
            <a href="#review">Review</a>
            <a href="#downloads">CSV files</a>
          </nav>
          {key === "software" && (
            <section id="trial" className={s.check}>
              <h2>Run the Juniper test</h2>
              <p>
                Start with the fictional FY2025 ledger. Ask for the top ten accounts and the top ten
                parent groups as a share of net revenue. Save the first answer. Then give only reviewer A
                the two-row map and repeat the questions. Every account absent from the map is its own parent.
              </p>
              <div className={s.actions}>
                <a download="Juniper-ledger-v1.csv" href={filePath("Juniper-ledger-v1.csv")}>Download ledger v1 · 52 rows</a>
                <a download="Juniper-map-v2.csv" href={filePath("Juniper-map-v2.csv")}>Download map v2 · 2 rows</a>
              </div>
              <p className={s.note}>
                Both downloads are public. Set the different permissions inside the trial workspace.
                Keep the answer key below out of the vendor’s inputs.
              </p>
            </section>
          )}
          {key === "comparison" && <ProductSources />}
          <section id="evidence">
            <span className={s.label}>Synthetic example · {guide.example}</span>
            <h2>{guide.title}</h2>
            <p>{guide.finding}</p>
            <div className={s.scroll} role="region" tabIndex={0} aria-label="Example evidence">
              <table>
                <caption>Illustrative records · {guide.example}</caption>
                <thead>
                  <tr>{guide.columns.map((label) => <th scope="col" key={label}>{label}</th>)}</tr>
                </thead>
                <tbody>
                  {guide.rows.map(([item, ...values]) => (
                    <tr key={item}>
                      <th scope="row">{item}</th>
                      {values.map((value, i) => <td key={guide.columns[i + 1]}>{value}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className={s.actions} id="downloads">
              <a href={example} download={guide.slug + "-example.csv"}>Download sample CSV</a>
              <a href={worksheet} download={guide.slug + "-worksheet.csv"}>Download blank worksheet</a>
            </div>
          </section>
          <section id="method">
            <h2>How to check the evidence</h2>
            <p>{guide.method}</p>
          </section>
          {key === "comparison" && <TrialScorecard />}
          {key === "monitoring" && <><PortfolioTest /><MonitoringFiles /></>}
          {key === "revision" && <ForecastCheck />}
          {key === "earnings" && <EarningsCheck />}
          <section id="review">
            <h2>{guide.challenge}</h2>
            <p>{guide.exception}</p>
            <h3>What to send the reviewer</h3>
            <p>{guide.handoff}</p>
          </section>
          <section>
            <h2>Related resources</h2>
            <ul className={s.related}>
              {(key === "revision" || key === "memo" || key === "verification") && (
                <li><a href={reviewPath}>Compare actual forecast disclosures in three SEC filings</a></li>
              )}
              {guide.related.map((other) => (
                <li key={other}><a href={guidePath(other)}>{guides[other].question}</a></li>
              ))}
              <li>
                {key === "verification"
                  ? <a href="/trust-safety">How Centropy handles access and authority</a>
                  : <a href="/product#northstar">Explore the Northstar deal in Centropy</a>}
              </li>
            </ul>
            <p className={s.note}>
              Finnor · US private equity examples. All records are fictional. Your firm’s policies govern actual
              decisions. For corrections, <a href={"mailto:" + siteConfig.contactEmail}>contact Finnor</a> with
              the page and row in question. Keep confidential deal information out of email.
            </p>
          </section>
        </article>
      </MarketingChrome>
    </>
  )
}
