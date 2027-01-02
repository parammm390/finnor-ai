import * as Sentry from "@sentry/nextjs"

export function register() {
  const dsn = process.env.SENTRY_DSN
  if (!dsn) return

  Sentry.init({
    dsn,
    environment: process.env.FINNOR_ENVIRONMENT || process.env.VERCEL_ENV || process.env.NODE_ENV,
    release: process.env.FINNOR_COMMIT_SHA || process.env.NEXT_PUBLIC_FINNOR_COMMIT_SHA || process.env.VERCEL_GIT_COMMIT_SHA,
    tracesSampleRate: 0.1,
  })
}

export const onRequestError = Sentry.captureRequestError
