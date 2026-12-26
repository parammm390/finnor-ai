"use client"

// Single fetch surface for every CENTROPY panel. Both reads and writes go through the
// same-origin /api/centropy/* proxy and forward the caller's real Supabase session
// token — the finnor-os backend's own requireContext/RBAC decides what a signed-in
// user can see and do. A separately opt-in CENTROPY test mode can use the legacy shared
// owner key from localStorage for repeated product testing without creating users; it
// is disabled unless NEXT_PUBLIC_CENTROPY_TEST_MODE=1.

import { getCurrentAccessToken, getCurrentSessionKey, getCurrentAccessGeneration, rejectCurrentWorkspaceAccess } from "./centropy-auth"
import { businessInvalidationRevision, mutationProjectionTags, publishBusinessInvalidation } from "./business-invalidation"
import { resolveBrowserRouteDecision } from "@/lib/centropy/browser-route-decisions"
import { startupReadTimeout } from "@/lib/centropy/workspace-timeout"
import { advancePrivateReadGeneration, getPrivateReadGeneration } from "./private-read-generation"

const TEST_KEY_STORAGE = "centropy_admin_key"
const LEGACY_TEST_KEY_STORAGE = "jarvis_admin_key"
const TEST_MODE = process.env.NODE_ENV !== "production" && (process.env.NEXT_PUBLIC_CENTROPY_TEST_MODE || process.env.NEXT_PUBLIC_JARVIS_TEST_MODE) === "1"

export function getCentropyTestKey(): string | null {
  if (!TEST_MODE || typeof window === "undefined") return null
  return window.localStorage.getItem(TEST_KEY_STORAGE) ?? window.localStorage.getItem(LEGACY_TEST_KEY_STORAGE)
}

export function setCentropyTestKey(key: string): void {
  if (!TEST_MODE || typeof window === "undefined") return
  window.localStorage.setItem(TEST_KEY_STORAGE, key)
}

export function clearCentropyTestKey(): void {
  if (typeof window === "undefined") return
  window.localStorage.removeItem(TEST_KEY_STORAGE)
  window.localStorage.removeItem(LEGACY_TEST_KEY_STORAGE)
}

export class CentropyApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly retryable = status === 0 || status >= 500,
    /** Parsed upstream error envelope. Durable mutation routes can include
     * identifiers (notably workId) even when the request ends in recovery. */
    public readonly details?: unknown,
  ) {
    super(message)
    this.name = "CentropyApiError"
  }
}

// The server proxy owns a 20s upstream read budget. Give it enough time to return
// either the real response or its stable 504; aborting first would manufacture
// SOURCE UNAVAILABLE while the same request was still legitimately running.
export const CENTROPY_GET_TIMEOUT_MS = 22_000
// The proxy owns a 60s durable-write budget. The browser waits slightly longer so
// it receives the proxy's authoritative response (including a stable 504) rather
// than aborting an action that may already have committed.
export const CENTROPY_MUTATION_TIMEOUT_MS = 65_000

// ---------------------------------------------------------------------------
// Request telemetry — every REAL fetch this page makes is published here, so the
// SystemConsole can stream genuine backend traffic (method, status, measured ms).
// ---------------------------------------------------------------------------
export interface CentropyRequestLog {
  method: "GET" | "POST" | "PUT" | "DELETE"
  path: string
  status: number
  ms: number
  at: number
}
const requestListeners = new Set<(r: CentropyRequestLog) => void>()
export function onCentropyRequest(cb: (r: CentropyRequestLog) => void): () => void {
  requestListeners.add(cb)
  return () => requestListeners.delete(cb)
}
function publish(r: CentropyRequestLog): void {
  requestListeners.forEach((cb) => cb(r))
}

function authHeaders(): Record<string, string> | undefined {
  const token = getCurrentAccessToken()
  if (token) return { authorization: `Bearer ${token}` }
  const testKey = getCentropyTestKey()
  return testKey ? { "x-centropy-key": testKey } : undefined
}

type CentropyMethod = "GET" | "POST" | "PUT" | "DELETE"

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "network failure"
}

function captureResponseScope(assertRequestCurrent: () => void) {
  const sessionKey = getCurrentSessionKey()
  const accessGeneration = getCurrentAccessGeneration()
  const credential = getCurrentAccessToken()
  const assertCurrent = () => {
    if (sessionKey !== getCurrentSessionKey()
      || credential && (getCurrentAccessGeneration() !== accessGeneration || getCurrentAccessToken() !== credential)) {
      throw new CentropyApiError("The authenticated session changed. Reload the current authorized state.",
        401, false, { code: "AUTHENTICATED_SCOPE_CHANGED" })
    }
    assertRequestCurrent()
  }
  return {
    assertCurrent,
    async acceptHeaders(response: Response) {
      assertCurrent()
      // Only an independent identity denial closes the entire private workspace.
      if (credential && (response.status === 401 || response.status === 403)
        && response.headers.get("x-finnor-identity-state") === "denied") {
        rejectCurrentWorkspaceAccess(credential, accessGeneration)
        // Complete the bounded HTTP response while discarding its body.
        await response.body?.pipeTo(new WritableStream()).catch(() => undefined)
        throw new CentropyApiError("Your workspace access is no longer available. Retry verification or sign in again.",
          response.status, false)
      }
    },
  }
}

function parseJsonResponse<T>(res: Response, text: string, method: CentropyMethod, path: string): T {
  let json: unknown = undefined
  if (text.trim()) {
    try {
      json = JSON.parse(text)
    } catch {
      throw new CentropyApiError(`${method} ${path} returned invalid JSON`, 502)
    }
  }
  if (!res.ok) {
    const message = json && typeof json === "object" && "error" in json && typeof json.error === "string" ? json.error : `${method} ${path} failed (${res.status})`
    throw new CentropyApiError(message, res.status, undefined, json)
  }
  return json as T
}

async function centropyRequest<T>(method: CentropyMethod, path: string, body?: unknown, params?: Record<string, string>, invalidate = true, signal?: AbortSignal): Promise<T> {
  const qs = params && Object.keys(params).length ? `?${new URLSearchParams(params).toString()}` : ""
  const started = performance.now()
  let status = 0
  const controller = new AbortController()
  const startup = startupReadTimeout(method, path)
  const timeoutMs = startup ? startup + 2_000 : method === "GET" ? CENTROPY_GET_TIMEOUT_MS : CENTROPY_MUTATION_TIMEOUT_MS
  const timeoutId = globalThis.setTimeout(() => controller.abort(), timeoutMs)
  const cancel = () => controller.abort(signal?.reason)
  signal?.addEventListener("abort", cancel, { once: true })
  if (signal?.aborted) cancel()
  const auth = authHeaders()
  const responseScope = captureResponseScope(() => signal?.throwIfAborted())
  try {
    signal?.throwIfAborted()
    if (method !== "GET" && !auth) {
      status = 401
      throw new CentropyApiError(auth ? "Sign in required" : "Test key or sign in required", 401, false)
    }
    const binary = method === "POST" && (path === "capabilities/runs" || /^documents\/[0-9a-f-]{36}\/artifact\/upload$/i.test(path)) && body instanceof ArrayBuffer
    const res = await fetch(`/api/centropy/${path}${qs}`, {
      method,
      cache: "no-store",
      headers: {
        ...(auth ?? {}),
        ...(method !== "GET" ? { "content-type": binary ? "application/octet-stream" : "application/json" } : {}),
      },
      ...(method !== "GET" ? { body: binary ? body : JSON.stringify(body ?? {}) } : {}),
      signal: controller.signal,
    })
    status = res.status
    await responseScope.acceptHeaders(res)
    const text = await res.text()
    responseScope.assertCurrent()
    const value = parseJsonResponse<T>(res, text, method, path)
    if (method !== "GET" && invalidate) {
      const route = path.replace(/^\/+/, "").split("/")
      if (resolveBrowserRouteDecision(method, route)?.classification !== "READ")
        advancePrivateReadGeneration()
      const conversationOnly = method === "POST" && route.length === 1 && route[0] === "actions"
        && value !== null && typeof value === "object" && "conversationOnly" in value && value.conversationOnly === true
      if (!conversationOnly)
        publishBusinessInvalidation({ tags: mutationProjectionTags(path, method), source: "mutation", path })
    }
    return value
  } catch (error) {
    if (signal?.aborted) throw new CentropyApiError("Request cancelled. Read the original native record before another action.", 0, false, { code: "REQUEST_ABORTED" })
    if (isAbortError(error)) {
      status = 504
      throw new CentropyApiError(`${method} ${path} timed out after ${timeoutMs / 1000} seconds`, 504)
    }
    if (error instanceof CentropyApiError) throw error
    status = 503
    throw new CentropyApiError(`${method} ${path} unavailable: ${errorMessage(error)}`, 503)
  } finally {
    signal?.removeEventListener("abort", cancel)
    globalThis.clearTimeout(timeoutId)
    controller.abort()
    publish({ method, path: `/${path}`, status, ms: Math.round(performance.now() - started), at: Date.now() })
  }
}
/** These reads replace authorized state; they are not financial mutations and
 * must not recursively invalidate every WORLD poll. Never retry a write here. */
export function centropyControl<T>(operation: string, input: unknown): Promise<T> {
  return centropyRequest<T>("POST", "live-controls", { operation, input }, undefined, operation === "dispatch")
}

interface PendingRead {
  controller: AbortController
  result: Promise<unknown>
  readers: number
}

const pendingReads = new Map<string, PendingRead>()

function cancelledRead(): CentropyApiError {
  return new CentropyApiError("Read cancelled.", 0, false, { code: "REQUEST_ABORTED" })
}

/** Share concurrent canonical reads within one exact authenticated scope epoch.
 * No resolved response is cached, and writes always retain their own request. */
function sharedRead<T>(method: "GET" | "POST", path: string, body?: unknown, params?: Record<string, string>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(cancelledRead())
  const key = JSON.stringify([getCurrentSessionKey(), getCurrentAccessGeneration(), getPrivateReadGeneration(), authHeaders(), businessInvalidationRevision(), method, path, body, params])
  const read = pendingReads.get(key) ?? (() => {
    const controller = new AbortController()
    const created = { controller, result: centropyRequest<T>(method, path, body, params, false, controller.signal), readers: 0 }
    pendingReads.set(key, created)
    void created.result.finally(() => { if (pendingReads.get(key) === created) pendingReads.delete(key) }).catch(() => {})
    return created
  })()
  read.readers += 1
  return new Promise<T>((resolve, reject) => {
    let finished = false
    const finish = () => {
      if (finished) return false
      finished = true
      signal?.removeEventListener("abort", abort)
      read.readers -= 1
      return true
    }
    const abort = () => {
      if (!finish()) return
      if (read.readers === 0 && pendingReads.get(key) === read) {
        pendingReads.delete(key)
        read.controller.abort()
      }
      reject(cancelledRead())
    }
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
    void read.result.then(value => { if (finish()) resolve(value as T) }, error => { if (finish()) reject(error) })
  })
}

export async function centropyGet<T>(path: string, params?: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const session = getCurrentSessionKey()
  try {
    return await sharedRead<T>("GET", path, undefined, params, signal)
  } catch (error) {
    // A cold first read can exceed the proxy deadline. Limit recovery to the
    // two startup GETs. Never repeat a write or carry a read across sessions.
    if (!(error instanceof CentropyApiError) || error.status !== 504 || !error.retryable ||
        !(path === "me" || (path === "threads" && !params?.cursor)) ||
        !session || session !== getCurrentSessionKey() || signal?.aborted) throw error
    return sharedRead<T>("GET", path, undefined, params, signal)
  }
}

export async function centropyPost<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const capability = resolveBrowserRouteDecision("POST", path.replace(/^\/+/, "").split("/"))
  if (capability?.classification === "READ") return sharedRead<T>("POST", path, body, undefined, signal)
  return centropyRequest<T>("POST", path, body, undefined, true, signal)
}

export async function centropyPostRead<T>(
  path: string, body: unknown, scope: { signal: AbortSignal; isCurrent: () => boolean },
): Promise<T> {
  if (resolveBrowserRouteDecision("POST", path.replace(/^\/+/, "").split("/"))?.classification !== "READ") {
    throw new Error("Expected a registered read operation")
  }
  if (!scope.isCurrent()) throw new CentropyApiError("The authenticated Work scope changed.", 401, false)
  const read = async () => {
    const result = await sharedRead<T>("POST", path, body, undefined, scope.signal)
    if (!scope.isCurrent()) throw new CentropyApiError("The authenticated Work scope changed.", 401, false)
    return result
  }
  try {
    return await read()
  } catch (error) {
    if (!(error instanceof CentropyApiError) || !error.retryable || error.status === 504 || scope.signal.aborted || !scope.isCurrent()) throw error
    return read()
  }
}

export async function centropyPut<T>(path: string, body: unknown): Promise<T> {
  return centropyRequest<T>("PUT", path, body)
}

export async function centropyDelete<T>(path: string, body?: unknown): Promise<T> {
  return centropyRequest<T>("DELETE", path, body)
}

/** Download immutable bytes through the same authenticated, tenant-scoped proxy. */
export async function uploadWorkFile(scope: {workId:string; inputId:string; documentId:string; expectedHead:string},
  file: File, current: () => boolean) {
  if (!getCurrentAccessToken() || !current()) throw Error("An active signed Work is required.")
  if (file.size < 1 || file.size > 10_485_760) throw Error("Choose a nonempty Office file up to 10 MiB.")
  const session = captureResponseScope(() => { if (!current()) throw Error("The selected Work changed.") })
  const bytes = await file.arrayBuffer()
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("")
  session.assertCurrent()
  const {workId,inputId,documentId,expectedHead} = scope
  const result = await centropyRequest<{documentId:string; workId:string; inputId:string; version:{id:string;byte_sha256:string}}>(
    "POST", "documents/" + documentId + "/artifact/upload", bytes, {workId,inputId,expectedHead,sha256})
  session.assertCurrent()
  if (result?.documentId !== documentId || result.workId !== workId || result.inputId !== inputId ||
      result.version?.byte_sha256 !== sha256 || !/^[a-f0-9-]{36}$/i.test(result.version.id) || result.version.id === expectedHead)
    throw Error("Could not verify the new version. Refresh the Work before retrying.")
  return result.version.id
}

export async function centropyDownload(path: string, fileName: string, params: Record<string, string>, scope?: {
  isCurrent: () => boolean
  expectedSha256?: string
  beforePublication?: (signal: AbortSignal, headers: Headers) => Promise<void>
}): Promise<void> {
  const responseScope = captureResponseScope(() => {
    if (scope && !scope.isCurrent()) throw new CentropyApiError("Artifact selection changed. Download discarded.", 401, false)
  })
  responseScope.assertCurrent()
  const started = performance.now()
  let status = 0
  const controller = new AbortController()
  const timer = globalThis.setTimeout(() => controller.abort(), CENTROPY_GET_TIMEOUT_MS)
  try {
    const response = await fetch(`/api/centropy/${path}?${new URLSearchParams(params)}`, {
      headers: authHeaders(), cache: "no-store", signal: controller.signal,
    })
    status = response.status
    await responseScope.acceptHeaders(response)
    if (!response.ok) {
      const text = await response.text()
      responseScope.assertCurrent()
      parseJsonResponse(response, text, "GET", path)
    }
    if (params.export === "deal-memo" || params.export === "deal-deck") {
      const expected = "application/vnd.openxmlformats-officedocument." +
        (params.export === "deal-memo" ? "wordprocessingml.document" : "presentationml.presentation")
      if (response.headers.get("content-type")?.split(";")[0] !== expected)
        throw new CentropyApiError("The server did not return the requested file.", 502, false)
      if (!response.headers.has("x-finnor-document-sha256") || !response.headers.has("x-finnor-closing-query"))
        throw new CentropyApiError("The closing file has no verifiable receipt.", 502, false)
    }
    const bytes = await response.blob()
    responseScope.assertCurrent()
    const transportDigest = response.headers.get("x-finnor-document-sha256")
    let receivedDigest: string | undefined
    if (scope?.expectedSha256 !== undefined || transportDigest !== null || (path.startsWith("documents/") && params.versionId)) {
      const digest = await crypto.subtle.digest("SHA-256", await bytes.arrayBuffer())
      const hex = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2,"0")).join("")
      responseScope.assertCurrent()
      receivedDigest = hex
      if ((transportDigest !== null && transportDigest !== hex) ||
          (scope?.expectedSha256 !== undefined && hex !== scope.expectedSha256)) throw new CentropyApiError("Downloaded bytes do not match the cited version.", 409, false)
    }
    // A selected version or an employee's rights can change during a slow body.
    // Recheck the exact signed route after the last byte, within the original timeout.
    const exactDocument = /^documents\/([a-f0-9-]+)$/i.exec(path)
    if (exactDocument && params.versionId) {
      const current = await centropyGet<{ documentId: string; versionId: string; sha256: string }>(
        `documents/${exactDocument[1]}`, { versionId: params.versionId, view: "version-access" }, controller.signal)
      responseScope.assertCurrent()
      if (current.documentId !== exactDocument[1] || current.versionId !== params.versionId ||
          current.sha256 !== receivedDigest) {
        throw new CentropyApiError("The cited version could not be verified.", 409, false)
      }
    }
    if (scope?.beforePublication) await scope.beforePublication(controller.signal, response.headers)
    controller.signal.throwIfAborted()
    responseScope.assertCurrent()
    const href = URL.createObjectURL(bytes)
    const link = document.createElement("a")
    link.href = href
    link.download = fileName.replace(/[\r\n"\\/]/g, "_").slice(0, 200)
    link.click()
    globalThis.setTimeout(() => URL.revokeObjectURL(href), 1_000)
  } catch (error) {
    if (isAbortError(error)) { status = 504; throw new CentropyApiError("Artifact download timed out", 504) }
    if (error instanceof CentropyApiError) throw error
    status = 503
    throw new CentropyApiError(`Artifact download unavailable: ${errorMessage(error)}`, 503)
  } finally {
    globalThis.clearTimeout(timer)
    controller.abort()
    publish({ method: "GET", path: `/${path}`, status, ms: Math.round(performance.now() - started), at: Date.now() })
  }
}

export async function uploadResearchPdf(file: File, uploadId: string, signal: AbortSignal) {
  if (!getCurrentAccessToken()) throw new Error("Sign in to upload a research PDF.")
  if (file.size < 1 || file.size > 10_485_760) throw new Error("Choose a PDF up to 10 MiB.")
  const session = captureResponseScope(() => signal.throwIfAborted())
  const bytes = await file.arrayBuffer()
  if (new TextDecoder().decode(bytes.slice(0, 5)) !== "%PDF-") throw new Error("Choose a valid PDF.")
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("")
  session.assertCurrent()
  const response = await centropyRequest<unknown>("POST", "capabilities/runs", bytes, { uploadId, sha256 }, true, signal)
  session.assertCurrent()
  return { response, sha256 }
}
