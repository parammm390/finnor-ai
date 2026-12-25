// Local Next dev compiles API routes on the first request. Give just the
// initial workspace GETs one compile window. Keep all production deadlines
// and every mutation, artifact, OAuth and decision request unchanged.
export function startupReadTimeout(method: string, path: string) {
  if (process.env.NODE_ENV !== "development" || method !== "GET") return null
  return /^(?:me|health|user-prefs|threads(?:\/[a-f0-9-]{36})?)$/i.test(path) ? 45_000 : null
}
