// Editorial extracts. A period is always an estimate. Never combine an actual and a projection.
// Each row is FY, revenue, adjusted EBITDA, unlevered free cash flow and (Squarespace only)
// unlevered free cash flow after stock-based compensation. All amounts are USD millions.
export type Estimate = readonly [number, number, number, number | null, number?]
type Projection = { name: string, page: number, use: string, rows: readonly Estimate[] }
export type Issuer = { name: string, source: string, filing: string, sets: readonly Projection[] }

export const reviewPath = "/resources/deal-forecast-comparison"
export const extract = "Deal-forecasts.csv"
export const measures = ["Revenue", "Adjusted EBITDA", "Unlevered free cash flow", "UFCF after SBC"]
export const issuers: readonly Issuer[] = [
  {
    name: "KORE Group Holdings",
    source: "https://www.sec.gov/Archives/edgar/data/1855457/000114036126025086/ny20068726x6_defm14a.htm",
    filing: "Definitive merger proxy · pp. 42–44",
    sets: [
      {
        name: "July 2025", page: 42,
        use: "July projections as displayed in the definitive proxy",
        rows: [
          [2026, 295, 67, 43],
          [2027, 318, 78, 45],
          [2028, 344, 90, 53],
          [2029, 373, 103, 62],
        ],
      },
      {
        name: "October 2025", page: 43,
        use: "Special committee approved the October version on October 20, 2025",
        rows: [
          [2026, 295, 63, 41],
          [2027, 318, 74, 41],
          [2028, 344, 87, 50],
          [2029, 373, 100, 59],
        ],
      },
      {
        name: "February 2026", page: 43,
        use: "Special committee approved use by Rothschild & Co on February 18, 2026",
        rows: [
          [2026, 295, 63, 39],
          [2027, 318, 74, 42],
          [2028, 344, 87, 50],
          [2029, 373, 100, 59],
        ],
      },
    ],
  },
  {
    name: "Squarespace",
    source: "https://www.sec.gov/Archives/edgar/data/1496963/000114036124041970/ny20030653x19_sc14d9a.htm",
    filing: "Schedule 14D-9, amendment 1 · pp. 46–48",
    sets: [
      {
        name: "April 2024", page: 48,
        use: "April basis, before adjusting for the pending Tock sale. Provided for the May 12 opinion",
        rows: [
          [2024, 1216, 291, 331, 198],
          [2025, 1374, 371, 392, 226],
          [2026, 1539, 446, 448, 268],
          [2027, 1740, 537, 527, 337],
          [2028, 1932, 627, 616, 423],
          [2029, 2125, 709, 696, 483],
        ],
      },
      {
        name: "September 2024", page: 48,
        use: "Pro forma for the pending Tock sale. Used for the September 8 opinion",
        rows: [
          [2024, 1157, 301, 336, 213],
          [2025, 1308, 383, 398, 245],
          [2026, 1461, 456, 452, 286],
          [2027, 1652, 546, 530, 354],
          [2028, 1822, 627, 612, 436],
          [2029, 1999, 703, 687, 494],
        ],
      },
    ],
  },
  {
    name: "Dun & Bradstreet",
    source: "https://www.sec.gov/Archives/edgar/data/1799208/000110465925047992/tm2513251-2_defm14a.htm",
    filing: "Definitive merger proxy · pp. 39–43",
    sets: [
      {
        name: "September 2024", page: 41,
        use: "Original five-year projection available for buyer diligence",
        rows: [
          [2025, 2564, 1014, 388],
          [2026, 2729, 1102, 515],
          [2027, 2911, 1203, 630],
          [2028, 3116, 1318, 714],
          [2029, 3344, 1448, 806],
        ],
      },
      {
        name: "January 2025 base", page: 42,
        use: "Baseline scenario for buyer diligence",
        rows: [
          [2025, 2464, 970, null],
        ],
      },
      {
        name: "January 2025 alternative", page: 42,
        use: "Alternative growth assumptions for buyer diligence",
        rows: [
          [2025, 2482, 988, null],
        ],
      },
      {
        name: "March 2025", page: 42,
        use: "Updated projections approved for use by BofA Securities",
        rows: [
          [2025, 2476, 970, 485],
          [2026, 2580, 1021, 534],
          [2027, 2704, 1083, 589],
          [2028, 2845, 1157, 645],
          [2029, 3001, 1243, 714],
        ],
      },
    ],
  },
]

export function forecastExport() {
  return [
    ["Issuer", "Projection set", "Fiscal year estimate", "Currency", "Unit", ...measures.slice(0, 3),
      "Unlevered free cash flow after stock-based compensation (Squarespace only)", "Table page", "Context", "SEC source"],
    ...issuers.flatMap(company => company.sets.flatMap(set =>
      set.rows.map(([year, revenue, ebitda, free, net]) => [
        company.name, set.name, year + "E", "USD", "millions", revenue, ebitda,
        free ?? "", net ?? "", set.page, set.use, company.source,
      ]))),
  ]
}

// Keep the original table order, including parallel alternatives from the same month.
export function comparisons(company: Issuer) {
  return company.sets.flatMap((left, i) => company.sets.slice(i + 1).flatMap(right =>
    left.rows.flatMap(a => {
      const b = right.rows.find(row => row[0] === a[0])
      if (!b) return []
      const changes = measures.slice(0, Math.max(a.length, b.length) - 1).map((label, j) => {
        const first = a[j + 1] ?? null
        const second = b[j + 1] ?? null
        return { label, first, second, delta: first === null || second === null ? null : second - first }
      })
      return [{ left, right, year: a[0], changes }]
    })))
}

export const changeFile = "Deal-forecast-changes.csv"

export function rowId(company: string, version: string, year: number) {
  return [company, version, String(year)].join("-").toLowerCase().replace(/[^a-z0-9]+/g, "-")
}

export function changeExport() {
  return [
    ["Issuer", "Year", "First set", "Second set", "Unit", "Revenue change", "Adjusted EBITDA change",
      "Unlevered free cash flow change", "First table page", "Second table page", "SEC filing"],
    ...issuers.flatMap(issuer => comparisons(issuer).map(({ left, right, year, changes }) =>
      [issuer.name, year + "E", left.name, right.name, "USD millions",
        ...changes.slice(0, 3).map(change => change.delta ?? ""), left.page, right.page, issuer.source])),
  ]
}
