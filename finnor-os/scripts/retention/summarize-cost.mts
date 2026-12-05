import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

const [logPath, output, group = "retention_", mode = "paired"] = process.argv.slice(2);
if (!logPath || !output) throw new Error("Expected PostgreSQL JSON-plan log and output directory");
const log = await readFile(logPath, "utf8");
const prefix = /^.*?\b(retention_[a-z0-9_]+) LOG:  duration: ([\d.]+) ms  plan:\r?\n/gm;
const labels = mode === "restore" ? ["snapshot", "authority", "target"] : mode === "consumer" ? ["all"] : ["baseline", "candidate"];
const scales = mode === "consumer" ? [1] : [1, 100];
const allowedTags = new Set(scales.flatMap(scale => labels.map(revision => `${group}${revision}_${scale}`)));
type Plan = { [key: string]: unknown; Plans?: Plan[] };
const traces: Array<{ tag: string; durationMs: number; explain: { [key: string]: unknown; Plan: Plan } }> = [];
function endObject(start: number): number {
  let depth = 0, quoted = false, escaped = false;
  for (let end = start; end < log.length; end++) {
    const char = log[end];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return end + 1;
  }
  throw new Error(`Incomplete plan at byte offset ${start}`);
}
for (const match of log.matchAll(prefix)) {
  if (!allowedTags.has(match[1]!)) continue;
  const start = log.indexOf("{", match.index! + match[0].length);
  if (mode !== "paired") {
    // Large INSERT parameter strings can be interleaved by PostgreSQL's shared
    // stderr checkpoint output. Validate every complete Plan subtree separately;
    // never discard a failed plan or silently repair numeric execution evidence.
    const field = /(?:^|\n)[\t ]*"Plan":\s*\{/g; field.lastIndex = start;
    const found = field.exec(log);
    if (!found) throw new Error(`Missing Plan for ${match[1]} at ${start}`);
    const planStart = log.indexOf("{", found.index), planEnd = endObject(planStart);
    const preamble = log.slice(start, found.index), planText = log.slice(planStart, planEnd);
    const queryField = preamble.match(/"Query Text":\s*("(?:[^"\\]|\\.)*")/);
    let queryText = queryField?.[1] ?? "unavailable";
    try { queryText = JSON.parse(queryText); } catch { /* retained raw prefix/hash below */ }
    let plan: Plan;
    try { plan = JSON.parse(planText); }
    catch { throw new Error(`Invalid Plan subtree for ${match[1]} at ${planStart}; measurement is incomplete`); }
    traces.push({ tag: match[1]!, durationMs: Number(match[2]), explain: {
      "Query Text": queryText.slice(0, 512),
      "Query Text SHA256": createHash("sha256").update(queryText).digest("hex"),
      "Non-plan prefix bytes": Buffer.byteLength(preamble),
      "Non-plan prefix SHA256": createHash("sha256").update(preamble).digest("hex"),
      "Plan SHA256": createHash("sha256").update(planText).digest("hex"), Plan: plan,
      "Nested Context": /^.*?\bCONTEXT:/m.test(log.slice(planEnd, log.indexOf(" LOG:  duration:", planEnd))),
    } });
  } else {
    traces.push({ tag: match[1]!, durationMs: Number(match[2]), explain: JSON.parse(log.slice(start, endObject(start))) });
  }
}
const summary: Record<string, { statements: number; executorRowVisits: number; bitmapIndexEntries: number; relationVisits: Record<string, number>; mutationRows: number | null }> = {};
function scan(plan: Plan, row: typeof summary[string]) {
  const type = String(plan["Node Type"] ?? "");
  const loops = Number(plan["Actual Loops"] ?? 0);
  if (type.includes("Scan") && typeof plan["Relation Name"] === "string") {
    const visits = loops * (Number(plan["Actual Rows"] ?? 0) + Number(plan["Rows Removed by Filter"] ?? 0) + Number(plan["Rows Removed by Index Recheck"] ?? 0));
    row.executorRowVisits += visits;
    const relation = plan["Relation Name"];
    row.relationVisits[relation] = (row.relationVisits[relation] ?? 0) + visits;
  }
  if (type === "Bitmap Index Scan") row.bitmapIndexEntries += loops * Number(plan["Actual Rows"] ?? 0);
  for (const child of plan.Plans ?? []) scan(child, row);
}
for (const trace of traces) {
  const row = summary[trace.tag] ??= { statements: 0, executorRowVisits: 0, bitmapIndexEntries: 0, relationVisits: {}, mutationRows: 0 };
  row.statements++; scan(trace.explain.Plan, row);
}
const targetPhases: Record<string, { statements: number; executorRowVisits: number; bitmapIndexEntries: number; relationVisits: Record<string, number>; mutationRows: number | null }> = {};
const pending = new Map<string, typeof traces>();
if (mode === "restore") for (const trace of traces.filter(trace => trace.tag.includes("_target_"))) {
  if (trace.explain["Nested Context"]) {
    const batch = pending.get(trace.tag) ?? []; batch.push(trace); pending.set(trace.tag, batch); continue;
  }
  const query = String(trace.explain["Query Text"] ?? "");
  const kind = /^INSERT INTO finnor_os\."/.test(query) ? "snapshot_load"
    : /information_schema\.|to_regclass\(|current_database\(|finnor_os\._migrations/.test(query) ? "catalogue_admission" : "disposition_filter";
  const row = targetPhases[`${trace.tag}:${kind}`] ??= { statements: 0, executorRowVisits: 0, bitmapIndexEntries: 0, relationVisits: {}, mutationRows: null };
  for (const member of [...(pending.get(trace.tag) ?? []), trace]) { row.statements++; scan(member.explain.Plan, row); }
  pending.delete(trace.tag);
}
if (pending.size) throw new Error("Nested restore plans lack their completed outer statement");
for (const scale of scales) for (const revision of labels) {
  const report = JSON.parse(await readFile(join(output, mode === "restore" ? `restore-${scale}.json` : mode === "consumer" ? `consumers-${scale}.json` : `${revision}-${scale}.json`), "utf8"));
  const row = summary[`${group}${revision}_${scale}`];
  if (!row) throw new Error(`Missing raw plans for ${revision} at ${scale}`);
  row.mutationRows = mode === "consumer" ? Number(report.mutationRows) : mode === "restore" ? (revision === "target" ? Number(report.mutationRows) : null)
    : report.purgeTableStats ? report.purgeTableStats.reduce((sum: number, table: Record<string, string>) =>
      sum + Number(table.n_tup_ins) + Number(table.n_tup_upd) + Number(table.n_tup_del), 0) : null;
}
const traceText = traces.map(trace => JSON.stringify(trace)).join("\n") + "\n";
await writeFile(join(output, mode === "paired" ? "plan-traces.jsonl" : "plan-traces.jsonl.gz"), mode === "paired" ? traceText : gzipSync(traceText));
await writeFile(join(output, "paired-row-visits.json"), JSON.stringify({
  metric: "Sum of actual relation scan output plus removed/filter/recheck rows, multiplied by actual loops. Includes nested SQL functions and triggers. PostgreSQL may round per-loop averages; these are executor-visible visits, not invisible MVCC tuples or B-tree comparisons.",
  accounting: "Mutation rows and bitmap index entries reported separately; actual index bytes, migration/backfill WAL, purge WAL and full independent readback rows are in paired artifacts. Parent and child statement buffers are not summed, since PostgreSQL includes nested work in parent buffer counters.",
  ...(mode !== "paired" ? { rawPlanCapture: "Every tagged statement's complete Plan subtree is validated and preserved. SQL text is previewed and hashed; non-plan prefixes are hashed. Bound-parameter logging is disabled for the ordered replay. Raw local PostgreSQL log retained separately. Initial unordered capture was rejected, not partially counted.",
    rawLogSha256: createHash("sha256").update(log).digest("hex"), rawLogBytes: Buffer.byteLength(log), targetPhases } : {}),
  runs: summary,
}, null, 2) + "\n");
console.log(JSON.stringify(summary));
