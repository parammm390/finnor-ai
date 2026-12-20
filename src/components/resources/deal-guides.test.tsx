import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import sitemap from "@/app/sitemap"
import { publicMetadata } from "@/config/public-metadata"
import { PageIdentity } from "@/components/marketing/PageIdentity"
import { guideKeys, guides, guidePath } from "@/content/deal-guides"
import { approved, compareForecast, csvLink, earningsCase, juniperFiles, revision, shipmentSheet } from "./example-data"

function decoded(link: string) {
  return decodeURIComponent(link.slice(link.indexOf(",") + 1)).replace(/^\uFEFF/, "").replace(/\r\n$/, "")
}

describe("public records", () => {
  it("reproduces the vendor test from both downloadable source files", () => {
    const { ledger, mapping } = juniperFiles()
    const rows = (url: string) => decoded(url).split("\r\n").slice(1).map(row => row.slice(1, -1).split('","'))
    const accounts = rows(ledger)
    const pairs = rows(mapping)
    expect(accounts).toHaveLength(52)
    expect(new Set(accounts.map(row => row[1])).size).toBe(52)
    expect(pairs).toHaveLength(2)
    const parents = new Map(pairs.map(([, child, parent]) => [child, parent]))
    const grouped = new Map<string, number>()
    for (const [, id, sales] of accounts) {
      const group = parents.get(id) ?? id
      grouped.set(group, (grouped.get(group) ?? 0) + Number(sales))
    }
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
    const top = (xs: number[]) => sum(xs.sort((a, b) => b - a).slice(0, 10))
    const original = accounts.map(row => Number(row[2]))
    expect(sum(original)).toBe(48_200_000)
    expect(sum([...grouped.values()])).toBe(sum(original))
    expect(top(original)).toBe(15_424_000)
    expect(top([...grouped.values()])).toBe(16_870_000)
    expect(guides.software.method).toContain("$1.446M")
  })

  it("never counts the deposit twice or rolls the entire seller case into a scenario", () => {
    expect(guides.earnings.rows.reduce((sum, row) => sum + Number(row[1]), 0)).toBe(600_000)
    expect(earningsCase("0")).toMatchObject({ total: 7_850_000, gap: 150_000 })
    expect(earningsCase("150000")).toMatchObject({ total: 8_000_000, gap: 0 })
    expect(earningsCase("200000")).toMatchObject({ total: 8_050_000, gap: -50_000 })
    for (const invalid of ["", " ", "-1", "0.5", "200001", "1e4", "=123"]) expect(earningsCase(invalid)).toBeNull()
  })

  it("distinguishes an unchanged total from an unchanged schedule", () => {
    expect(compareForecast(["27", "27", "24", "30"])).toMatchObject({ total: 108, difference: -12, percent: -10 })
    expect(compareForecast(["30", "30", "26", "34"])).toMatchObject({ total: 120, percent: 0, changed: true })
    expect(compareForecast(["30", "30", "30", "30"])?.changed).toBe(false)
    expect(compareForecast(["0", "0", "0", "0"])?.percent).toBe(-100)
    for (const invalid of ["", " ", "-1", "1.2", "1e2", "1000000", "=2"]) {
      expect(compareForecast([invalid, "0", "0", "0"])).toBeNull()
    }
    expect(compareForecast(["30"])).toBeNull()
  })

  it("lets a reviewer reproduce D14 from D10:D13 without transferring a vote", () => {
    for (const [version, quarters, total] of [["7", approved, 120], ["8", revision, 108]] as const) {
      const file = decoded(shipmentSheet(version, quarters))
      const values = file.split("\r\n").slice(9).map((row) => Number(row.split(",")[3].replaceAll('"', "")))
      expect(values).toHaveLength(5)
      expect(values[4]).toBe(total)
      expect(values.slice(0, 4).reduce((sum, x) => sum + x)).toBe(total)
      expect(file.includes("Vote 04")).toBe(version === "7")
    }
    expect(decoded(shipmentSheet("Scenario", approved))).toContain("Pending review")
    expect(decoded(csvLink([['x,"y"', "=1+1"]]))).toBe('"x,""y""","\'=1+1"')
  })

  it("publishes unique guides with evidence, meaningful onward links and no workspace URLs", () => {
    const paths = sitemap().map(({ url }) => new URL(url).pathname)
    expect(new Set(paths).size).toBe(paths.length)
    expect(paths.some((path) => path.startsWith("/centropy"))).toBe(false)
    expect(guides.memo.related).toEqual(expect.arrayContaining(["diligence", "verification", "revision"]))
    for (const key of guideKeys) {
      const guide = guides[key]
      expect(paths).toContain(guidePath(key))
      expect(guide.rows.length).toBeGreaterThan(1)
      expect(guide.related.length).toBeGreaterThanOrEqual(2)
      expect(new Set([key, ...guide.related]).size).toBe(1 + guide.related.length)
      for (const neighbor of guide.related) expect(paths).toContain(guidePath(neighbor))
    }
  })

  it("binds identity to the public URL and safely preserves qualifiers with markup characters", () => {
    const description = "Starts around $30,000. </script><script>unexpected</script>"
    const metadata = publicMetadata("/pricing", "Pricing", description)
    expect(metadata.robots).toMatchObject({ index: true, follow: true, googleBot: { index: true } })
    const html = renderToStaticMarkup(<PageIdentity metadata={metadata} />)
    expect(html.match(/<script/g)).toHaveLength(1)
    const data = JSON.parse(html.slice(html.indexOf(">") + 1, html.lastIndexOf("</script>")))
    expect(data["@graph"]).toContainEqual(expect.objectContaining({
      "@id": "https://finnorai.com/pricing#webpage",
      url: "https://finnorai.com/pricing",
      description,
    }))
    expect(html).not.toContain("InStock")
    expect(html).not.toContain('"offers"')
  })
})
