#!/usr/bin/env node
/** Reuse locked external installations without borrowing another checkout's workspaces. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { access, lstat, mkdir, readFile, readdir, readlink, realpath, rename, symlink, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

const options = Object.fromEntries(process.argv.slice(2).map(argument => {
  const match = /^--([^=]+)=(.+)$/.exec(argument)
  assert(match, `Expected --name=value: ${argument}`)
  return [match[1], match[2]]
}))
for (const key of Object.keys(options)) assert(["root", "provider", "tree", "receipt", "backup-root"].includes(key), `Unknown option: ${key}`)
for (const key of ["root", "provider", "receipt", "backup-root"]) assert(options[key], `--${key} is required`)
const root = await realpath(resolve(options.root)), provider = await realpath(resolve(options.provider))
assert(root !== provider, "Target must be a distinct checkout")
const tree = options.tree ?? "finnor-os"
assert([".", "finnor-os"].includes(tree), "--tree must be . or finnor-os")
const target = resolve(root, tree), source = resolve(provider, tree)
const hash = bytes => createHash("sha256").update(bytes).digest("hex")
const exists = async path => { try { await access(path); return true } catch { return false } }
const inside = (base, path) => path.startsWith(`${base}${sep}`)
const lockBytes = await readFile(join(target, "package-lock.json"))
const entries = Object.entries(JSON.parse(lockBytes).packages)
  .filter(([path]) => path && `/${path}`.includes("/node_modules/"))
  .sort(([a], [b]) => a.split("/").length - b.split("/").length || a.localeCompare(b))
const checked = [], omittedOptional = [], workspaces = []
// Validate everything before changing the target's dependency namespace.
for (const [path, entry] of entries) {
  assert(!isAbsolute(path) && !path.split("/").includes(".."), "Lockfile package escaped checkout")
  if (entry.link) {
    const destination = await realpath(resolve(target, entry.resolved))
    assert(inside(root, destination), `Workspace escaped checkout: ${path}`)
    workspaces.push({ alias: path, target: entry.resolved })
    continue
  }
  const packageFile = join(source, path, "package.json")
  if (!await exists(packageFile)) {
    assert(entry.optional, `Required installed package is missing: ${path}`)
    omittedOptional.push({ path, version: entry.version, os: entry.os, cpu: entry.cpu, libc: entry.libc })
    continue
  }
  const bytes = await readFile(packageFile), actual = JSON.parse(bytes)
  assert.equal(actual.version, entry.version, `Installed version differs from lock: ${path}`)
  checked.push({ path, version: actual.version, packageJsonSha256: hash(bytes) })
}
const namespace = join(target, "node_modules")
const existing = await lstat(namespace).catch(error => { if (error.code === "ENOENT") return null; throw error })
let backup = null
if (existing) {
  assert(existing.isSymbolicLink(), "Refusing to replace an existing real dependency directory")
  const directory = join(resolve(options["backup-root"]), basename(root))
  await mkdir(directory, { recursive: true })
  backup = join(directory, `${tree === "." ? "root" : tree}-node_modules.link`)
  assert(!await lstat(backup).catch(error => { if (error.code === "ENOENT") return null; throw error }), "Dependency backup already exists")
  await rename(namespace, backup)
}
await mkdir(namespace, { recursive: true })
const parents = new Set(), externalLinks = []
for (const [path, entry] of entries) {
  const destination = join(target, path)
  if (entry.link) {
    await mkdir(dirname(destination), { recursive: true })
    await symlink(relative(dirname(destination), resolve(target, entry.resolved)), destination)
  } else {
    if (!checked.some(item => item.path === path)) continue
    let parent = dirname(destination), inherited = false
    while (inside(target, parent)) {
      if ((await lstat(parent).catch(() => null))?.isSymbolicLink()) { inherited = true; break }
      parent = dirname(parent)
    }
    // Nested external dependencies remain in the verified package installation;
    // never create a file through one of those shared symlinks.
    if (inherited) continue
    await mkdir(dirname(destination), { recursive: true })
    await symlink(join(source, path), destination)
    externalLinks.push(path)
  }
  parents.add(basename(dirname(destination)).startsWith("@") ? dirname(dirname(destination)) : dirname(destination))
}
for (const parent of parents) {
  const original = join(source, relative(target, parent), ".bin")
  if (!await exists(original)) continue
  const binaries = join(parent, ".bin")
  await mkdir(binaries, { recursive: true })
  for (const entry of await readdir(original, { withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue
    let link = await readlink(join(original, entry.name))
    if (isAbsolute(link)) {
      assert(inside(source, link), "Absolute executable link escaped provider installation")
      link = relative(binaries, join(target, relative(source, link)))
    }
    if (await exists(resolve(binaries, link)) && !await exists(join(binaries, entry.name))) await symlink(link, join(binaries, entry.name))
  }
}
for (const workspace of workspaces) assert.equal(await realpath(join(target, workspace.alias)), await realpath(resolve(target, workspace.target)))
const receipt = { schema: "centropy.local-workspace-dependencies/v1", tree, lockSha256: hash(lockBytes),
  method: "external installed versions checked against lock; workspace aliases point into target checkout", checkedPackageVersions: checked,
  omittedOptional, workspaceLinks: workspaces, externalPackageSymlinks: externalLinks,
  previousNamespacePreserved: backup ? `${basename(root)}/${basename(backup)}` : null,
  limitations: ["Package versions and package.json hashes are verified; this does not recreate npm tarball integrity verification."] }
await mkdir(dirname(resolve(options.receipt)), { recursive: true })
await writeFile(options.receipt, JSON.stringify(receipt, null, 2) + "\n")
console.log(JSON.stringify({ tree, checkedPackages: checked.length, workspaceLinks: workspaces.length,
  omittedOptional: omittedOptional.length, previousNamespacePreserved: Boolean(backup) }))
