import { readFile } from "node:fs/promises"

const template = new URL("../../docs/centropy/employee-task-study/operator-transcripts.tsv", import.meta.url)
const columns = [
  "operator_slot", "profile", "cut", "case", "task", "started_at", "stopped_at",
  "active_seconds", "wrong_turns", "repeated_input", "avoidable_interactions",
  "required_decisions", "evidence", "checker_disposition",
]
const dispositions = new Set(["CORRECT", "INCORRECT", "REFUSED", "INTERRUPTED"])
const timestamp = /T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const key = row => columns.slice(0, 5).map(column => row[column]).join("\t")

async function readRows(path) {
  const [header, ...lines] = (await readFile(path, "utf8")).trimEnd().split(/\r?\n/)
  if (header !== columns.join("\t")) throw new Error("Use the registered transcript columns.")

  const rows = new Map()
  for (const [index, line] of lines.entries()) {
    const number = index + 2
    const fields = line.split("\t")
    if (fields.length !== columns.length) throw new Error(`Row ${number} has an unexpected column count.`)
    const row = Object.fromEntries(columns.map((column, index) => [column, fields[index]]))
    if (rows.has(key(row))) throw new Error(`Row ${number} repeats a registered task.`)
    rows.set(key(row), { ...row, number })
  }
  return rows
}

function measurement(row) {
  const disposition = row.checker_disposition
  if (disposition === "NOT RUN") {
    if (columns.slice(5, -1).some(column => row[column].trim())) {
      throw new Error(`Row ${row.number} contains evidence but is marked NOT RUN.`)
    }
    return null
  }
  if (!dispositions.has(disposition)) throw new Error(`Row ${row.number} needs a checker disposition.`)
  if (!row.evidence.trim()) throw new Error(`Row ${row.number} needs the observer’s evidence reference.`)
  const start = Date.parse(row.started_at)
  const stop = Date.parse(row.stopped_at)
  const elapsedSeconds = (stop - start) / 1000
  const activeSeconds = Number(row.active_seconds)
  if (!timestamp.test(row.started_at) || !timestamp.test(row.stopped_at) ||
      !Number.isFinite(elapsedSeconds) || !/^\d+(?:\.\d+)?$/.test(row.active_seconds) ||
      activeSeconds < 0 || activeSeconds > elapsedSeconds) {
    throw new Error(`Row ${row.number} needs valid timestamps and active seconds within the observed interval.`)
  }

  const totals = {}
  for (const column of ["wrong_turns", "repeated_input", "avoidable_interactions", "required_decisions"]) {
    const count = Number(row[column])
    if (!/^\d+$/.test(row[column]) || !Number.isSafeInteger(count)) {
      throw new Error(`Row ${row.number} needs a nonnegative integer for ${column}.`)
    }
    totals[column] = count
  }
  return { disposition, activeSeconds, ...totals }
}

function perCut(rows) {
  const observed = rows.flatMap(row => row.observed ? [row.observed] : [])
  const correct = observed.filter(row => row.disposition === "CORRECT").length
  const sum = field => observed.reduce((total, row) => total + row[field], 0)
  return {
    offered: rows.length,
    observed: observed.length,
    independentlyCorrect: correct,
    activeSeconds: sum("activeSeconds"),
    wrongTurns: sum("wrong_turns"),
    repeatedInput: sum("repeated_input"),
    avoidableInteractions: sum("avoidable_interactions"),
    requiredDecisions: sum("required_decisions"),
    activeMinutesPerCorrect: correct ? sum("activeSeconds") / correct / 60 : null,
    avoidableInteractionsPerCorrect: correct ? sum("avoidable_interactions") / correct : null,
  }
}

function comparison(rows) {
  const baseline = perCut(rows.filter(row => row.cut === "baseline"))
  const candidate = perCut(rows.filter(row => row.cut === "candidate"))
  const ratio = field => baseline.observed === baseline.offered && candidate.observed === candidate.offered &&
    baseline[field] > 0 && candidate[field] !== null ? candidate[field] / baseline[field] : null
  const decision = value => ({ ratio: value, target: 0.01,
    status: value === null ? "UNMEASURED" : value <= 0.01 ? "MET" : "ABOVE TARGET" })
  const pairsObserved = rows.filter(row => row.cut === "baseline" && row.observed && rows.some(other =>
    other.cut === "candidate" && other.observed && row.operator_slot === other.operator_slot &&
    row.profile === other.profile && row.task === other.task)).length
  return { baseline, candidate, pairsOffered: baseline.offered, pairsObserved,
    activeEmployeeMinutes: decision(ratio("activeMinutesPerCorrect")),
    avoidableInteractions: decision(ratio("avoidableInteractionsPerCorrect")) }
}

const planned = await readRows(template)
const actual = process.argv[2] ? await readRows(process.argv[2]) : planned
if (actual.size !== planned.size || [...planned.keys()].some(key => !actual.has(key))) {
  throw new Error("The transcript needs all registered tasks and their assigned cuts, profiles and case packs.")
}
const rows = [...actual.values()].map(row => ({ ...row, observed: measurement(row) }))
const groups = field => Object.fromEntries([...new Set(rows.map(row => row[field]))].map(value =>
  [value, comparison(rows.filter(row => row[field] === value))]))
console.log(JSON.stringify({
  evidence: "Observer-graded employee transcript",
  overall: comparison(rows),
  byProfile: groups("profile"),
  byTask: groups("task"),
}, null, 2))
