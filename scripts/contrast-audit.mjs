// CI contrast gate for the active Centropy product and authentication palettes.

import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function read(path) {
  return readFileSync(join(repoRoot, path), "utf8")
}

function colorToken(source, name, file) {
  const visited = new Set()
  while (!visited.has(name)) {
    visited.add(name)
    const value = source.match(new RegExp("--" + name + "\\s*:\\s*([^;]+);"))?.[1].trim()
    if (!value) throw new Error("Missing color token --" + name + " in " + file)
    const alias = /^var\(--([\w-]+)\)$/.exec(value)
    if (!alias) return value
    name = alias[1]
  }
  throw new Error("Circular color token --" + name + " in " + file)
}

function parseColor(input) {
  const hex = /^#([0-9a-f]{6})$/i.exec(input)
  if (hex) {
    const value = Number.parseInt(hex[1], 16)
    return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255, alpha: 1 }
  }
  const rgb = /^rgb\(\s*(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})(?:\s*\/\s*(\d*\.?\d+))?\s*\)$/.exec(input)
  if (rgb) {
    const [r, g, b] = rgb.slice(1, 4).map(Number)
    const alpha = Number(rgb[4] ?? 1)
    if (r <= 255 && g <= 255 && b <= 255 && alpha <= 1) return { r, g, b, alpha }
  }
  throw new Error("Unsupported audit color " + input)
}

function relativeLuminance({ r, g, b }) {
  const channel = (value) => {
    const srgb = value / 255
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function contrastRatio(foreground, background) {
  const ink = parseColor(foreground)
  const surface = parseColor(background)
  if (surface.alpha !== 1) throw new Error("The audited surface must be opaque: " + background)
  const first = relativeLuminance({
    r: ink.r * ink.alpha + surface.r * (1 - ink.alpha),
    g: ink.g * ink.alpha + surface.g * (1 - ink.alpha),
    b: ink.b * ink.alpha + surface.b * (1 - ink.alpha),
  })
  const second = relativeLuminance(surface)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

const checks = []
function check(label, foreground, background) {
  const ratio = contrastRatio(foreground, background)
  checks.push({ label, ratio: Math.round(ratio * 100) / 100, minimum: 4.5, pass: ratio >= 4.5 })
}

const workstationPath = "src/components/centropy/shell/centropy-base.css"
const workstation = read(workstationPath)
const surfaces = ["ct-bg", "ct-thread", "ct-raised", "ct-panel"]
const textColors = ["ct-text", "ct-muted", "ct-faint", "ct-accent", "ct-amber", "ct-red"]
const workstationColors = Object.fromEntries(
  [...surfaces, ...textColors].map((name) => [name, colorToken(workstation, name, workstationPath)]),
)
for (const text of textColors) {
  for (const surface of surfaces) {
    check("--" + text + " on --" + surface, workstationColors[text], workstationColors[surface])
  }
}
check("Sign-in action", workstationColors["ct-bg"], colorToken(workstation, "taste-action", workstationPath))

const themePath = "src/components/centropy/centropy-theme.css"
const theme = read(themePath)
const resetFormPath = "src/components/centropy/lib/ResetPasswordForm.tsx"
const resetForm = read(resetFormPath)
const resetSurfaces = [...resetForm.matchAll(/bg-\[(#[0-9a-f]{6})\]/gi)].map((match) => match[1])
if (!resetSurfaces.length) throw new Error("Missing password reset surface colors in " + resetFormPath)
for (const name of ["j-text", "j-text-dim", "j-text-faint", "j-cyan"]) {
  const color = colorToken(theme, name, themePath)
  for (const surface of resetSurfaces) {
    check("--" + name + " on password reset " + surface, color, surface)
  }
}

const failed = checks.filter((result) => !result.pass)
console.log(JSON.stringify({ checks, failedCount: failed.length }, null, 2))
if (failed.length) {
  console.error("contrast-audit: " + failed.length + " text pairing(s) are below WCAG AA 4.5:1.")
  process.exit(1)
}
