// Phase 1.4: security headers on the Centropy app + its API proxy. Deployment-hosted
// Supabase and monitoring endpoints vary, so connect-src accepts HTTPS/WSS origins.
// The page routes and higher-risk embedding directives remain first-party only.
if (process.env.NODE_ENV === "production" && [
  process.env.CENTROPY_TEST_MODE, process.env.NEXT_PUBLIC_CENTROPY_TEST_MODE, process.env.NEXT_PUBLIC_JARVIS_TEST_MODE,
].includes("1")) {
  throw new Error("Centropy shared-key test mode is disabled in production")
}

const DEVELOPMENT_AUTH_ORIGIN = (() => {
  if (process.env.NODE_ENV !== "development" && process.env.FINNOR_X1_FRONTEND_INSTALL !== "1" &&
    !(process.env.FINNOR_Z1_INSTALLED_DEVELOPMENT === "1" &&
    process.env.FINNOR_ENVIRONMENT === "ordinary_disposable" && process.env.FINNOR_Z1_PROFILE === "ordinary_disposable")) return ""
  try {
    const url = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL || "")
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) ||
      !url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return ""
    return ` ${url.origin}`
  } catch {
    return ""
  }
})()

const CENTROPY_CSP = [
  "default-src 'self'",
  // Next's production runtime still needs inline bootstrap scripts. Development
  // bundles use eval for source maps; production remains eval-free.
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  `connect-src 'self' https: wss:${DEVELOPMENT_AUTH_ORIGIN}`,
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
  "script-src-attr 'none'",
].join("; ")

const SECURITY_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=()" },
]

import { withSentryConfig } from "@sentry/nextjs/config"
import { createRequire } from "node:module"
import { dirname, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"

// Linked dependency checkouts must live inside Turbopack's resolution root.
// Normal installations resolve to this project; managed read-only overlays use
// their common parent without changing which product source is imported.
const projectRoot = dirname(fileURLToPath(import.meta.url))
const ownedFrontendProfiles = ["FINNOR_X1_FRONTEND_INSTALL", "FINNOR_Z1_FRONTEND_INSTALL", "FINNOR_W2_FRONTEND_INSTALL"]
  .filter(name => process.env[name] === "1")
const ownedFrontendInstall = ownedFrontendProfiles.length > 0
if (ownedFrontendProfiles.length > 1)
  throw new Error("Ambiguous owned frontend installation profile")
const nextPackageRoot = dirname(createRequire(import.meta.url).resolve("next/package.json"))
let dependencyRoot = projectRoot
while (relative(dependencyRoot, nextPackageRoot) === ".." || relative(dependencyRoot, nextPackageRoot).startsWith(`..${sep}`)) {
  const parent = dirname(dependencyRoot)
  if (parent === dependencyRoot) throw new Error("Linked Next dependency has no bounded common root")
  dependencyRoot = parent
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Make the no-DSN case a compile-time constant too. The browser can
  // otherwise retain an inactive monitoring SDK on every public route.
  env: { NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN ?? "" },
  // The floating development badge covers the Home control on narrow screens.
  devIndicators: false,
  // Diagnostic production builds retain maps so the route boundary guard can
  // prove module membership in the emitted chunks. Release defaults stay off.
  productionBrowserSourceMaps: process.env.CENTROPY_ROUTE_CHUNK_PROOF === "1",
  // Keep cache in memory so local and release builds do not consume a second
  // artifact-sized disk tree beside their actual server/client output.
  webpack(config) {
    config.cache = { type: "memory", maxGenerations: 1 }
    return config
  },
  ...(ownedFrontendInstall || process.env.FINNOR_FRONTEND_STANDALONE === "1" ? {
    output: "standalone",
    outputFileTracingRoot: dependencyRoot,
  } : {}),
  ...(ownedFrontendInstall ? {
    distDir: process.env.FINNOR_W2_FRONTEND_INSTALL === "1" ? ".next-w2-install" : process.env.FINNOR_Z1_FRONTEND_INSTALL === "1" ? ".next-z1-install" : ".next-x1-install",
  } : {}),
  turbopack: { root: dependencyRoot },
  // Disposable authenticated sessions use fresh local origins. Persisting each
  // development compilation grows a cache that these sessions cannot reuse.
  experimental: { turbopackFileSystemCacheForDev: false,
    ...(ownedFrontendInstall ? {
      cpus: 1, webpackMemoryOptimizations: true, preloadEntriesOnStart: false,
    } : {}),
  },
  allowedDevOrigins: ["127.0.0.1"],
  ...(process.env.FINNOR_V4_PROFILE === "DISPOSABLE" && process.env.FINNOR_V4_NO_PERSISTENT_BUILD_CACHE === "1" ? {
    webpack(config) {
      // Disposable verification must not spend its finite disk budget on a cache.
      config.cache = false
      return config
    },
  } : {}),
  // Release builds provide a commit-derived value. Keeping the Next build ID
  // deterministic makes the runtime release record independently checkable.
  generateBuildId: async () => process.env.FINNOR_BUILD_ID || process.env.VERCEL_GIT_COMMIT_SHA || null,
  async redirects() {
    return [
      {
        source: "/jarvis",
        destination: "/centropy",
        permanent: true,
      },
      {
        source: "/jarvis/:path*",
        destination: "/centropy/:path*",
        permanent: true,
      },
      {
        source: "/customers",
        destination: "/centropy/deals",
        permanent: true,
      },
      {
        source: "/schedule",
        destination: "/centropy/work",
        permanent: true,
      },
      {
        source: "/money",
        destination: "/centropy/deals",
        permanent: true,
      },
      {
        source: "/centropy/customers",
        destination: "/centropy/deals",
        permanent: true,
      },
      {
        source: "/centropy/schedule",
        destination: "/centropy/work",
        permanent: true,
      },
      {
        source: "/centropy/money",
        destination: "/centropy/deals",
        permanent: true,
      },
      {
        source: "/centropy/bridge",
        destination: "/centropy",
        permanent: true,
      },
      {
        source: "/centropy/classic",
        destination: "/centropy",
        permanent: true,
      },
      {
        source: "/centropy/next",
        destination: "/centropy",
        permanent: true,
      },
      {
        source: "/centropy/showtime",
        destination: "/centropy",
        permanent: true,
      },
      {
        source: "/centropy/stage",
        destination: "/centropy",
        permanent: true,
      },
      {
        source: "/demo",
        destination: "/product",
        permanent: true,
      },
      {
        source: "/demo/:path*",
        destination: "/product",
        permanent: true,
      },
      {
        source: "/dashboard-demo",
        destination: "/product",
        permanent: true,
      },
      {
        source: "/resources/admissions-ai-glossary",
        destination: "/resources/operating-glossary",
        permanent: true,
      },
      {
        source: "/resources/dispatch-ai-glossary",
        destination: "/resources/operating-glossary",
        permanent: true,
      },
      {
        source: "/resources/missed-call-cost-calculator",
        destination: "/resources/operational-drag-estimator",
        permanent: true,
      },
      {
        source: "/resources/pilot-setup-checklist",
        destination: "/resources/deployment-readiness-checklist",
        permanent: true,
      },
    ]
  },
  async rewrites() {
    return [
      {
        source: "/api/jarvis/:path*",
        destination: "/api/centropy/:path*",
      },
    ]
  },
  async headers() {
    return [
      {
        source: "/centropy/:path*",
        headers: [...SECURITY_HEADERS, { key: "Content-Security-Policy", value: CENTROPY_CSP }],
      },
      {
        source: "/api/centropy/:path*",
        headers: SECURITY_HEADERS,
      },
      {
        source: "/api/jarvis/:path*",
        headers: SECURITY_HEADERS,
      },
    ]
  },
}

// A2.T3: release-tagged Sentry (see sentry.{client,server,edge}.config.ts). Source-map
// upload only activates once SENTRY_AUTH_TOKEN/org/project are set — silent:true means
// it degrades to a no-op instead of failing the build in every env that doesn't have
// those yet (none currently do; Sentry error reporting itself doesn't need them).
export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,
  silent: true,
  widenClientFileUpload: false,
  telemetry: false,
})
