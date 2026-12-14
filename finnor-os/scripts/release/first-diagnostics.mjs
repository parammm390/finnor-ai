// Early diagnostics only. Never supplies the mandatory whole-project result.
// Use the installed compiler and the project's complete ambient declaration set.
import { execFileSync } from "node:child_process"
import { resolve, relative } from "node:path"
import ts from "typescript"

const configFile = resolve("tsconfig.json")
const config = ts.getParsedCommandLineOfConfigFile(configFile, {}, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic(diagnostic) { throw Error(diagnostic.messageText) },
})
if (!config || config.errors.length || !config.options.noEmit) throw Error("Full typecheck required for this project")
const base = process.argv[2]
if (!/^[a-f0-9]{40}$/.test(base ?? "")) throw Error("Expected a pinned comparison commit")
const paths = execFileSync("git", ["diff", "--no-ext-diff", "--no-textconv", "--no-renames",
  "--relative", "--name-only", "-z", "--diff-filter=AMT", base, "HEAD", "--", "."],
  { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }).split("\0").filter(Boolean)
const roots = new Set(config.fileNames)
const priority = paths.filter(path => roots.has(resolve(path))).sort((a, b) => {
  // Isolated regression tests first, then application code, then generated inputs.
  const rank = name => name.endsWith(".test.ts") ? 0 : name.endsWith(".generated.ts") ? 2 : 1
  return rank(a) - rank(b)
})
if (priority.length === 0) process.exit(0)
function report(file, issue) {
  // Do not echo identifiers, diagnostic text, untrusted workflow commands or entire source lines.
  const position = file.getLineAndCharacterOfPosition(issue.start ?? 0)
  console.error(JSON.stringify({ earlyDiagnostic: "TS" + issue.code, file: relative(process.cwd(), file.fileName),
    line: position.line + 1, column: position.character + 1, command: "npm --prefix finnor-os run typecheck" }))
  process.exitCode = 1
}

// A malformed edit should not have to wait for module resolution and binding of
// thousands of unrelated roots. Ask the installed parser first. Limit this
// speculative pass on large merges, and keep the complete check authoritative.
let remaining = 2 * 1024 * 1024
for (const path of priority.slice(0, 64)) {
  const name = resolve(path)
  const bytes = ts.sys.getFileSize(name)
  if (!bytes || bytes > remaining) continue
  remaining -= bytes
  const text = ts.sys.readFile(name)
  if (text === undefined) continue
  const file = ts.createSourceFile(name, text, config.options.target ?? ts.ScriptTarget.Latest)
  const syntax = file.parseDiagnostics?.find(d => d.category === ts.DiagnosticCategory.Error)
  if (syntax) {
    report(file, syntax)
    break
  }
}
if (!process.exitCode) checkProgramme()

function checkProgramme() {
  const program = ts.createProgram({ rootNames: config.fileNames, options: config.options, projectReferences: config.projectReferences })
  for (const path of priority) {
    const file = program.getSourceFile(resolve(path))
    if (!file) throw Error("Source absent from the configured programme")
    const errors = [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]
      .filter(d => d.category === ts.DiagnosticCategory.Error)
    if (!errors.length) continue
    report(file, errors[0])
    break
  }
}
