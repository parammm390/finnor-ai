// Next inlines the public DSN at build time. Keep startup synchronous when
// configured (including errors before hydration), and omit the SDK entirely
// from browser entry points when the deployment has no reporting destination.
export const browserMonitoring: typeof import("@sentry/nextjs") | undefined =
  typeof window !== "undefined" && process.env.NEXT_PUBLIC_SENTRY_DSN
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- synchronous conditional import before hydration
    ? require("@sentry/nextjs")
    : undefined
