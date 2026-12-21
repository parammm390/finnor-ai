// The same seven fictional records seed the workspace and the tour. No live deal data.
export const sources = [
  {
    id: "S1",
    name: "Financials · FY25",
    content:
      "Income statement v12 · USD millions. Revenue FY24 (C8) 40.8. Revenue FY25 (D8) 48.2. EBITDA FY24 8.0. EBITDA FY25 9.6. Both periods end in December. These are historical figures.",
  },
  {
    id: "S2",
    name: "Revenue bridge · page 4",
    content:
      "Working extract v2 · USD millions. Increased orders from existing customers +6.2, churn and contraction −1.1, net expansion +5.1 (F17), new business +2.3 (F18).",
  },
  {
    id: "S3",
    name: "Customer cohorts · E14",
    content:
      "Customer analysis v7. Top ten accounts generated $15.424M or 32% of FY25 revenue of $48.2M. Parent mapping and treatment of resellers are unspecified.",
  },
  {
    id: "S4",
    name: "Ledger · H24",
    content:
      "Ledger v18. The ten largest accounts generated $16.870M or 35% of $48.2M of FY25 revenue. Finance has not provided the allocation schedule.",
  },
  {
    id: "S5",
    name: "Closing checklist · Legal",
    content:
      "Financing requires written lender consent. The entity register has been checked. Legal has yet to receive a countersigned consent letter. A committee decision is a separate condition.",
  },
  {
    id: "S6",
    name: "Committee register",
    content:
      "Draft 2. No recorded investment decision. The chair records the vote after committee review. A draft request does not establish authority to close.",
  },
  {
    id: "S7",
    name: "Regional subset · Customer ledger.csv",
    content:
      "customer,parent,revenue\nAtlas East,Atlas,8020000\nAtlas West,Atlas,2010000\nBeacon,Beacon,6440000\nCedar,Cedar,5910000\nDelta,Delta,4060000\nElm,Elm,3010000\nForge,Forge,2170000\nGlade,Glade,790000",
  },
]

export const chapters = [
  { start: 0, name: "Growth", question: "Where did the growth come from?", cites: [0, 1] },
  { start: 7000, name: "Diligence", question: "Why don’t the reports match?", cites: [2, 3] },
  { start: 14500, name: "Downside", question: "What if Atlas cuts its orders?", cites: [6] },
  { start: 23500, name: "IC memo", question: "What goes to committee?", cites: [4, 5] },
]
export const duration = 32000
export function frame(value) {
  const time = Math.min(duration, Math.max(0, value))
  let index = 0
  while (index + 1 < chapters.length && time >= chapters[index + 1].start) index++
  return { time, index, elapsed: time - chapters[index].start }
}
export function usd(n) {
  return "$" + n.toLocaleString("en-US")
}
export function million(n, digits = 2) {
  return "$" + (n / 1e6).toFixed(digits) + "M"
}

// The statement and bridge report USD millions. Keep calculations in whole dollars.
function figure(record, pattern) {
  const match = sources[record].content.match(pattern)
  if (!match) throw Error("Missing figure in " + sources[record].id)
  return Math.round(Number(match[1]) * 1e6)
}
const start = figure(0, /\(C8\) ([\d.]+)\./)
const end = figure(0, /\(D8\) ([\d.]+)\./)
const existing = figure(1, /net expansion \+([\d.]+)/)
const fresh = figure(1, /new business \+([\d.]+)/)
const gain = end - start
export const growth = { start, end, existing, fresh, gain, rate: ((gain / start) * 100).toFixed(1) + "%" }
const cohorts = figure(2, /\$([\d.]+)M/)
const ledger = figure(3, /\$([\d.]+)M/)
const delta = ledger - cohorts
export const comparison = {
  cohorts,
  ledger,
  delta,
  points: (delta * 100) / end,
  low: (cohorts * 100) / end,
  high: (ledger * 100) / end,
}

// Read the fixed, unquoted regional extract separately from the FY25 reports.
export const accounts = sources[6].content
  .split("\n")
  .slice(1)
  .map((line) => {
    const [name, parent, dollars] = line.split(",")
    return { name, parent, amount: Number(dollars) }
  })
const total = accounts.reduce((sum, row) => sum + row.amount, 0)
const atlas = accounts.filter((row) => row.parent === "Atlas").reduce((sum, row) => sum + row.amount, 0)
export function downside(percent) {
  if (!Number.isInteger(percent) || percent < 0 || percent > 100)
    throw RangeError("Expected a whole percentage from 0 to 100.")
  const lost = (atlas * percent) / 100
  return { atlas, total, lost, remaining: total - lost, share: ((100 * atlas) / total).toFixed(1) + "%" }
}
export function draftMemo(percent) {
  const risk = downside(percent)
  return [
    "Project Northstar · Draft for committee review",
    "FY25 revenue rose " +
      growth.rate +
      " to " +
      million(end, 1) +
      ". Existing accounts contributed " +
      million(existing, 1) +
      " of the " +
      million(gain, 1) +
      " increase. [S1, S2]",
    "Finance needs to reconcile the top ten customer totals. Cohorts show " +
      comparison.low +
      "% and the ledger shows " +
      comparison.high +
      "%, a " +
      million(delta, 3) +
      " difference. [S3, S4]",
    "Atlas East and West account for " +
      risk.share +
      " of the regional ledger. A " +
      percent +
      "% decline in Atlas orders would reduce regional revenue by " +
      usd(risk.lost) +
      " to " +
      usd(risk.remaining) +
      ". This scenario covers the regional sample only. [S7]",
    "Before closing, obtain signed lender consent and confirm the committee vote. Neither is recorded. [S5, S6]",
  ].join("\n\n")
}

// One automatic pass demonstrates how the ledger responds. A manual
// assumption takes precedence for the rest of this visit, including replay.
export function demonstration(ms) {
  const u = Math.min(1, Math.max(0, (ms - chapters[2].start - 1700) / 2550))
  return Math.round(25 * u * u * (3 - 2 * u))
}
