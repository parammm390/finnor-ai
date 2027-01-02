import { browserMonitoring as Sentry } from "./src/lib/browser-monitoring";

Sentry?.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  environment: process.env.NEXT_PUBLIC_VERCEL_ENV ?? process.env.NODE_ENV ?? "development",
  release: process.env.NEXT_PUBLIC_FINNOR_COMMIT_SHA || process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA,
  tracesSampleRate: 0.1,
});

export function onRouterTransitionStart(url: string, navigationType: string) {
  if (!Sentry?.getClient()) return

  Sentry.addBreadcrumb({
    category: "navigation",
    message: `${navigationType} ${url}`,
    level: "info",
  })
}
