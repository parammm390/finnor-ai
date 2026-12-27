import { MarketingChrome } from "@/components/layout/MarketingChrome"
import { PageIdentity } from "@/components/marketing/PageIdentity"
import { ForecastComparison } from "@/components/resources/ForecastComparison"
import { filePath } from "@/components/resources/example-data"
import { publicMetadata, publicOrigin } from "@/config/public-metadata"
import { guidePath } from "@/content/deal-guides"
import { changeFile, extract, issuers, measures, reviewPath, rowId } from "@/content/transaction-forecasts"
import s from "@/components/resources/DealGuide.module.css"

export const metadata = publicMetadata(reviewPath, "Deal forecast comparison from three SEC filings",
  "Compare nine forecast sets from KORE, Squarespace and Dun & Bradstreet. Download 118 estimates and trace each figure to the table in the original SEC filing.")

const url = publicOrigin + reviewPath
const name = "Nine projection sets in US transaction filings"
const description = "Thirty-six rows link an issuer, a forecast version and a fiscal year to the source table. The 118 estimates are in millions of US dollars. Missing cash flow values are blank. An E after the year denotes an estimate."
const dataset = {
  "@context": "https://schema.org",
  "@type": "Dataset",
  "@id": url + "#data",
  name, description, url, version: "1",
  creator: { "@type": "Organization", name: "FINNOR", "@id": publicOrigin + "/#organization", url: publicOrigin },
  mainEntityOfPage: { "@id": url + "#webpage" },
  isBasedOn: issuers.map(issuer => issuer.source),
  distribution: [extract, changeFile].map(file => ({
    "@type": "DataDownload", name: file === extract ? "Source estimates" : "Same-year differences",
    encodingFormat: "text/csv", contentUrl: publicOrigin + filePath(file),
  })),
}

export default function DealForecastReview() {
  return (
    <>
      <PageIdentity metadata={metadata} />
      <MarketingChrome>
        <article className={s.article}>
          <header>
            <a href="/resources">Deal team resources</a>
            <h1>Which forecast belongs in the deal memo?</h1>
            <p>Use the projection set tied to the decision you are describing. KORE’s October and February forecasts
              both show $295 million of revenue and $63 million of adjusted EBITDA for 2026. One projects $41 million
              of unlevered free cash flow. The other projects $39 million.</p>
            <p className={s.note}>Finnor research · US transactions · Sources checked December 21, 2026</p>
          </header>
          <nav className={s.actions} aria-label="On this page">
            <a href="#compare">Compare estimates</a>
            <a href="#findings">Reproduce the results</a>
            <a href="#cases">Read three cases</a>
            <a href="#data">Check the sources</a>
            <a href={filePath(extract)} download={extract}>Download 36 rows as CSV</a>
          </nav>
          <ForecastComparison />
          <section id="findings">
            <h2>Can two forecasts agree on revenue and EBITDA but disagree on cash flow?</h2>
            <p>Yes. In KORE’s 2026 estimates, projected unlevered free cash flow fell $2 million. In 2027 it rose
              $1 million. The October 2025 and February 2026 sets show identical revenue and adjusted EBITDA for both
              years. The figures alone do not explain the cash movements.</p>
            <p>We paired every version with every other version for the same issuer and fiscal year, once per pair.
              Of 28 pairs, five lack a cash flow estimate on at least one side. Of the remaining 23, revenue or
              adjusted EBITDA differed in 19. Four matched on both. Two of those four had different cash flow.
              All four were KORE projections. The pairs share inputs and cannot establish an industry rate.</p>
            <p>Filter the changes file to nonblank cash flow in column H and zero in columns F and G.
              Two of the four remaining rows have a nonzero value in H. Each change is the second estimate
              minus the first, using rounded figures from the filing. The two January cases at Dun &amp; Bradstreet
              are simultaneous alternatives.</p>
            <div className={s.actions}>
              <a href={filePath(changeFile)} download={changeFile}>Download 28 same-year comparisons as CSV</a>
              <a href="#kore">Read the KORE source notes</a>
            </div>
          </section>
          <section id="cases">
            <h2>Three ways a correct number can mislead</h2>
            <h3 id="kore">KORE Group Holdings · The cash flow changed</h3>
            <p>From October 2025 to February 2026 the revenue and adjusted EBITDA estimates matched for every year from
              2026 through 2029. Projected unlevered free cash flow fell $2 million for 2026 and rose $1 million for 2027.
              The later two years matched at the precision shown. The special committee approved the February set for
              Rothschild &amp; Co’s work on February 18, 2026. See <a href={issuers[0].source}>proxy pages 42–44</a> and
              the <a href="https://www.sec.gov/Archives/edgar/data/1855457/000114036126028120/ef20077619_8k.htm">supplement to the cash flow analysis</a>.</p>
            <h3 id="squarespace">Squarespace · The business changed</h3>
            <p>The 2025 revenue estimate fell from $1,374 million to $1,308 million between April and September 2024.
              Adjusted EBITDA increased from $371 million to $383 million. September reflected the pending Tock sale.
              The figures alone cannot support a $66 million drop in demand.</p>
            <p>Centerview used the September forecast for its September 8 opinion. In that forecast, 2025 unlevered free
              cash flow was $398 million. The separate measure after stock-based compensation used in the discounted cash flow
              analysis was $245 million. Compare <a href={issuers[1].source}>amendment 1, pages 46–48</a> and the
              <a href="https://www.sec.gov/Archives/edgar/data/1496963/000114036124038138/ny20030653x9_defm14a.htm"> earlier proxy</a>.</p>
            <h3 id="dnb">Dun &amp; Bradstreet · Which January case?</h3>
            <p>The January 2025 baseline projected $970 million in 2025 adjusted EBITDA. The alternative projected
              $988 million. March showed $970 million. Depending on the January case, that was either unchanged or
              down $18 million. The buyer received both January cases. The board approved the March set for BofA
              Securities’ analysis. See <a href={issuers[2].source}>proxy pages 39 and 41–43</a>.</p>
          </section>
          <section id="data">
            <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(dataset).replace(/</g, "\\u003c") }} />
            <h2>{name}</h2>
            <p>{description} UFCF denotes unlevered free cash flow and SBC means stock-based compensation.</p>
            <p>We selected three cases with multiple estimates and a disclosed use for each version. The cases do
              not establish market frequency or forecast accuracy. Each company uses its own definitions. Compare
              within a company and preserve the original business scope. These forecasts do not establish actual performance. Inclusion implies no relationship with Finnor.</p>
            <p>For KORE, 2025 switched from forecast to actual and is excluded. For Squarespace, page 48 lists
              April first and then the updated set. We matched all 24 April estimates to the earlier proxy.
              For Dun &amp; Bradstreet the two January tables omit cash flow. N/A means a change cannot be calculated.</p>
            {issuers.map(company => (
              <div key={company.name}>
                <h3><a href={company.source}>{company.name} · {company.filing}</a></h3>
                <div className={s.scroll} role="region" tabIndex={0} aria-label={company.name + " projections"}>
                  <table>
                    <caption>{company.name} · USD millions</caption>
                    <thead><tr>
                      <th scope="col">Version</th><th scope="col">Year</th>
                      {measures.slice(0, company.sets[0].rows[0].length - 1).map(m => <th key={m} scope="col">{m}</th>)}
                      <th scope="col">Page</th>
                    </tr></thead>
                    <tbody>{company.sets.flatMap(set => set.rows.map(([year, ...values]) => (
                      <tr key={set.name + year} id={rowId(company.name, set.name, year)} tabIndex={-1}>
                        <th scope="row"><a href={"#" + rowId(company.name, set.name, year)}
                          aria-label={company.name + " " + set.name + " " + year + " estimate"}>{set.name}</a></th><td>{year}E</td>
                        {values.map((v, i) => <td key={i}>{v == null ? "Absent" : v.toLocaleString("en-US")}</td>)}
                        <td>{set.page}</td>
                      </tr>
                    )))}</tbody>
                  </table>
                </div>
              </div>
            ))}
          </section>
          <section id="memo">
            <h2>What to record in the memo</h2>
            <p>Keep the issuer, version, scenario, units, period, business scope and filing page together. Record
              who used the projection and for what purpose. An adviser’s authority to use a model does not establish
              authorization to close. Follow any transaction decision to its own record.</p>
            <div className={s.actions}>
              <a href={guidePath("revision")}>Test a forecast change</a>
              <a href={guidePath("memo")}>Read a sample IC memo</a>
              <a href={guidePath("verification")}>Verify a memo citation</a>
            </div>
          </section>
        </article>
      </MarketingChrome>
    </>
  )
}
