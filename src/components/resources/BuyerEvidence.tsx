import { publicOrigin } from "@/config/public-metadata"
import { guidePath } from "@/content/deal-guides"
import { softwareSources } from "@/content/software-selection"
import { filePath } from "./example-data"
import s from "./DealGuide.module.css"

export function ProductSources() {
  return (
    <section id="products">
      <h2>Which systems should you put on the shortlist?</h2>
      <p>
        Start with the job. A team missing introductions should start with the CRM group. If the numbers
        in the board pack keep changing, try the portfolio test before replacing a sourcing tool.
      </p>
      <p className={s.note}>
        Finnor publishes this comparison and sells Centropy. We selected ten products and services with
        public documentation relevant to US private equity work and included our own for comparison.
        Each appears under one documented use. Many cover more. We reviewed these sources on
        December 21, 2026. We have no head-to-head vendor results.
      </p>
      {softwareSources.map(group => (
        <div key={group.job}>
          <h3>{group.job}</h3>
          <div className={s.products}>
            {group.rows.map(([name, url, scope, test]) => (
              <div key={name}>
                <a href={url}>{name}<span className={s.sourceLabel}> · Publisher source</span></a>
                <p>{scope}</p>
                <p><strong>Try this</strong> · {test}</p>
              </div>
            ))}
          </div>
        </div>
      ))}
      <div className={s.actions}>
        <a href={filePath("Software-sources.csv")} download="Software-sources.csv">Download the 11 sources and trial questions</a>
        <a href={guidePath("monitoring") + "#files"}>Get the portfolio test files</a>
      </div>
      <p>
        Centropy is worth testing when your team needs to trace an investment memo to a source and review
        revisions. If you only need banker introductions, start with relationship mapping. If you need
        outsourced data collection, compare service terms and turnaround commitments.
      </p>
    </section>
  )
}

const downloads = [
  ["Cypress-ledgers.csv", "Four company ledgers"],
  ["Cypress-reports.csv", "256 candidate reports"],
  ["Cypress-answer-key.csv", "Reviewer answer key"],
]

export function MonitoringFiles() {
  const url = publicOrigin + guidePath("monitoring")
  const name = "Cypress portfolio reporting test · 256 synthetic cases"
  const description = "Four fictional companies report September 2025 net revenue in thousands of US dollars. Each row is a separate scenario. Blank cells mean missing reports. The answer key records differences as reported amount minus ledger amount."
  const data = {
    "@context": "https://schema.org",
    "@type": "Dataset",
    "@id": url + "#files",
    url, name, description,
    version: "1",
    creator: { "@type": "Organization", "@id": publicOrigin + "/#organization", name: "FINNOR", url: publicOrigin },
    mainEntityOfPage: { "@id": url + "#webpage" },
    distribution: downloads.map(([file, label]) => ({
      "@type": "DataDownload", name: label, encodingFormat: "text/csv", contentUrl: publicOrigin + filePath(file),
    })),
  }
  return (
    <section id="files">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }} />
      <span className={s.label}>Finnor · Dataset v1 · CSV</span>
      <h2>{name}</h2>
      <p>{description}</p>
      <p>
        Give the candidate only the first two files. Keep the answer key with the reviewer until the candidate
        exports its results. Compare by case ID. Incomplete rows have no total, and differences on the available
        companies still count. Treat the three files as one version.
      </p>
      <div className={s.actions}>
        {downloads.map(([file, label]) => <a key={file} href={filePath(file)} download={file}>{label}</a>)}
      </div>
      <p className={s.note}>
        To check the count in a spreadsheet, filter the answer key to 12,000 in column D and values above zero
        in column E. Eighteen cases should remain. These are deliberately constructed cases with equal weight.
      </p>
    </section>
  )
}
