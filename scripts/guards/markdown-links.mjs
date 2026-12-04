import { posix as path } from "node:path"
import { pathToFileURL } from "node:url"
import { git, rangeFromArgs } from "./added-lines.mjs"

const MARKDOWN = /\.(?:md|mdx|markdown|mdc)$/i
const INLINE_LINK = /\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\s*\)/g
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/

function pathsAt(revision) {
  return new Set(git(["ls-tree", "-rz", "--name-only", revision]).split("\0").filter(Boolean))
}

function targetsAt(files) {
  const targets = new Set(files)
  for (const file of files) {
    let directory = path.dirname(file)
    while (!targets.has(directory)) {
      targets.add(directory)
      directory = path.dirname(directory)
    }
  }
  return targets
}

function relativeLinks(file, markdown) {
  const links = []
  let fence
  for (const [index, line] of markdown.split("\n").entries()) {
    const match = FENCE.exec(line)
    if (fence) {
      if (match && match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) fence = undefined
      continue
    }
    if (match) {
      fence = match[1]
      continue
    }
    for (const [, angled, bare] of line.matchAll(INLINE_LINK)) {
      const href = angled ?? bare
      const rawPath = href.split(/[?#]/, 1)[0]
      if (!rawPath || /^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(rawPath)) continue
      let localPath
      try {
        localPath = decodeURIComponent(rawPath)
      } catch {
        localPath = rawPath
      }
      const target = path.normalize(path.join(path.dirname(file), localPath)).replace(/\/$/, "")
      links.push({ href, target, line: index + 1 })
    }
  }
  return links
}

export function brokenMarkdownLinks(base, head) {
  const before = pathsAt(base)
  const after = pathsAt(head)
  const priorTargets = targetsAt(before)
  const currentTargets = targetsAt(after)
  const changed = new Set(git(["diff", "--no-ext-diff", "--name-only", "-z", base, head]).split("\0"))
  const removedTargets = new Set([...priorTargets].filter(target => !currentTargets.has(target)))
  const failures = []

  for (const file of after) {
    if (!MARKDOWN.test(file) || (!changed.has(file) && removedTargets.size === 0)) continue
    const links = relativeLinks(file, git(["show", `${head}:${file}`]))
    const missing = links.filter(({ target }) => !currentTargets.has(target))
    if (missing.length === 0) continue
    const existing = changed.has(file) && before.has(file)
      ? new Set(relativeLinks(file, git(["show", `${base}:${file}`])).map(({ target }) => target))
      : new Set()
    for (const link of missing) {
      if (changed.has(file) && !existing.has(link.target) || removedTargets.has(link.target)) {
        failures.push(`${file}:${link.line}: local Markdown link ${link.href} has no tracked destination`)
      }
    }
  }
  return failures
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { base, head } = rangeFromArgs(process.argv)
  const failures = brokenMarkdownLinks(base, head)
  for (const failure of failures) console.error(failure)
  if (failures.length) process.exitCode = 1
  else console.log("Tracked local Markdown links resolve in the change.")
}
