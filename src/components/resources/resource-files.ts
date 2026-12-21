import { changeExport, changeFile, extract, forecastExport } from "@/content/transaction-forecasts"
import { guideKeys, guides } from "@/content/deal-guides"
import { softwareSources } from "@/content/software-selection"
import { approved, csvLink, juniperFiles, revision, shipmentSheet } from "./example-data"
import { companies, portfolioCases } from "./portfolio-cases"

// Static editorial files only. Never accept user input, filenames or URLs as data.
export function resourceFiles() {
  const files = new Map<string, string>()
  function add(name: string, link: string) {
    if (files.has(name) || !/^[a-zA-Z0-9-]+\.csv$/.test(name)) throw new Error("Invalid public filename")
    files.set(name, decodeURIComponent(link.slice(link.indexOf(",") + 1)))
  }
  for (const key of guideKeys) {
    const guide = guides[key]
    add(guide.slug + "-example.csv", csvLink([
      ["Synthetic example", ...guide.columns],
      ...guide.rows.map(row => [guide.example, ...row]),
    ]))
    add(guide.slug + "-worksheet.csv", csvLink([guide.columns, ...guide.rows.map(([item]) => [item, "", "", ""])]))
  }
  add(extract, csvLink(forecastExport()))
  add(changeFile, csvLink(changeExport()))
  const juniper = juniperFiles()
  add("Juniper-ledger-v1.csv", juniper.ledger)
  add("Juniper-map-v2.csv", juniper.mapping)
  add("Harbor-Forecast-v7.csv", shipmentSheet("7", approved))
  add("Harbor-Forecast-v8.csv", shipmentSheet("8", revision))
  add("Software-sources.csv", csvLink([
    ["Reviewed", "Workflow", "Product", "Publisher URL", "Documented use", "Proposed trial"],
    ...softwareSources.flatMap(group => group.rows.map(row => ["2026-12-21", group.job, ...row])),
  ]))
  const reports = portfolioCases()
  const period = "Synthetic Sep 2025 net revenue in USD thousands"
  const ids = companies.map(company => company.id)
  add("Cypress-ledgers.csv", csvLink([
    ["Basis", "Company", "Ledger amount"],
    ...companies.map(({ id, ledger }) => [period, id, ledger]),
  ]))
  add("Cypress-reports.csv", csvLink([
    ["Case", "Basis", ...ids],
    ...reports.map(({ id, rows }) => [id, period, ...rows.map(row => row.value ?? "")]),
  ]))
  add("Cypress-answer-key.csv", csvLink([
    ["Case", "Basis", "Status", "Reported total", "Absolute gap sum", "Missing", ...ids.map(id => id + " report minus ledger")],
    ...reports.map(report => [
      report.id, period, report.outcome, report.total ?? "", report.absoluteGap ?? "",
      report.missing.map(row => row.id).join(" | "), ...report.rows.map(row => row.gap ?? ""),
    ]),
  ]))
  return files
}
