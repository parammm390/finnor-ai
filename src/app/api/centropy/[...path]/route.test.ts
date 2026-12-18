import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const getServiceTokenMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/centropy/proxy-auth", () => ({ getServiceToken: getServiceTokenMock }))

import { DELETE, GET, POST, PUT } from "./route"
import { CENTROPY_PROXY_READ_TIMEOUT_MS, CENTROPY_PROXY_WRITE_TIMEOUT_MS } from "./proxy-config"

const fetchMock = vi.fn<typeof fetch>()
const AUTH = { authorization: "Bearer caller-token" }

function request(method: string, path: string, options: { headers?: Record<string, string>; query?: string; body?: unknown } = {}): NextRequest {
  const query = options.query ? `?${options.query}` : ""
  return new NextRequest(`http://localhost/api/centropy/${path}${query}`, {
    method,
    headers: options.headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
}

function params(path: string): { params: Promise<{ path: string[] }> } {
  return { params: Promise.resolve({ path: path.split("/") }) }
}

beforeEach(() => {
  process.env.NEXT_PUBLIC_OS_API_URL = "https://os.example.test"
  getServiceTokenMock.mockResolvedValue("service-token")
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }))
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("Phase 9 CENTROPY proxy boundary", () => {
  it("forwards the exact bytes and employee identity only for a scoped upload", async () => {
    const id = "11111111-1111-4111-8111-111111111111"
    const path = "documents/" + id + "/artifact/upload"
    const query = "?workId=" + id + "&inputId=" + id + "&expectedHead=" + id + "&sha256=" + "a".repeat(64)
    const bytes = Uint8Array.of(80, 75, 255, 0, 233, 144)
    const headers = { ...AUTH, "content-type": "application/octet-stream", "content-length": String(bytes.length) }
    const send = (q: string, h: Record<string,string>) => POST(new NextRequest("https://test.example/api/centropy/"+path+q,
      { method:"POST", headers:h, body:bytes }), params(path))
    expect((await send(query, headers)).status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe("https://os.example.test/api/" + path + query)
    expect(new Uint8Array(init!.body as ArrayBuffer)).toEqual(bytes)
    expect(init!.headers).toMatchObject(headers)
    fetchMock.mockClear()
    expect((await send(query, {})).status).toBe(401)
    expect((await send(query+"&workId="+id, headers)).status).toBe(400)
    expect((await send(query, {...headers,"content-length":"10"})).status).toBe(400)
    expect((await send(query, {...headers,"content-encoding":"gzip"})).status).toBe(400)
    expect((await send(query, {...headers,"content-length":"10485761"})).status).toBe(413)
    expect((await send(query, {...headers,"content-type":"application/json"})).status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("allows only the active PE product read contracts", async () => {
    for (const path of ["me", "workspace-config", "activity", "read-models/workforce-status", "read-models/attention", "works", "works/11111111-1111-4111-8111-111111111111", "investment-cases/11111111-1111-4111-8111-111111111111/underwriting", "underwriting/runs/11111111-1111-4111-8111-111111111111/explain", "underwriting/runs/diff", "private-equity/ic/cases/11111111-1111-4111-8111-111111111111"]) {
      expect((await GET(request("GET", path, { headers: AUTH }), params(path))).status, path).toBe(200)
    }
    for (const path of ["read-models/household-360", "dispatch/map", "resources/inventory", "dealer-zero/time-compression", "stats"]) {
      expect((await GET(request("GET", path, { headers: AUTH }), params(path))).status, path).toBe(404)
    }
  })

  it("allows the exact Company Brain, semantic Activity, action, and Workspace V3 write paths", async () => {
    for (const operation of ["roots", "projection", "search", "object", "traverse", "provenance", "history", "evidence-lineage", "decision-lineage", "available-actions", "context"]) {
      const path = `company-brain/${operation}`
      expect((await POST(request("POST", path, { headers: AUTH, body: {} }), params(path))).status, path).toBe(200)
    }
    expect((await POST(request("POST", "semantic-activity", { headers: AUTH, body: {} }), params("semantic-activity"))).status).toBe(200)
    expect((await POST(request("POST", "actions", { headers: AUTH, body: {} }), params("actions"))).status).toBe(200)
    expect((await PUT(request("PUT", "workspace-config", { headers: AUTH, body: {} }), params("workspace-config"))).status).toBe(200)
  })

  it("forwards a server-owned deadline and disconnect for a Company Brain read POST", async () => {
    const controller = new AbortController()
    const path = "company-brain/projection"
    const started = Date.now()
    const forwarded = new Promise<RequestInit>(resolve => {
      fetchMock.mockImplementation(async (_url, init) => {
        resolve(init ?? {})
        return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }))
      })
    })
    const pending = POST(new NextRequest(`http://localhost/api/centropy/${path}`, {
      method: "POST", headers: { ...AUTH, "x-finnor-read-deadline-at": "9999999999999" }, body: "{}", signal: controller.signal,
    }), params(path))
    const init = await forwarded
    const deadline = Number(new Headers(init.headers).get("x-finnor-read-deadline-at"))
    expect(deadline).toBeGreaterThanOrEqual(started + CENTROPY_PROXY_READ_TIMEOUT_MS)
    expect(deadline).toBeLessThan(Date.now() + CENTROPY_PROXY_READ_TIMEOUT_MS + 100)
    controller.abort()
    expect((await pending).status).toBe(499)
  })

  it("retries a temporarily locked read once with the same body, caller, and deadline", async () => {
    const path = "company-brain/projection"
    const body = { root: { entityType: "pe_deal", entityId: "11111111-1111-4111-8111-111111111111" } }
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503, headers: { "x-finnor-read-lock-retry": "once" } }))
    const result = await POST(request("POST", path, { body, headers: AUTH }), params(path))
    expect(result.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [first, second] = fetchMock.mock.calls.map(([, init]) => init)
    expect(first?.body).toBe(second?.body)
    expect(first?.signal).toBe(second?.signal)
    const forwarded = new Headers(first?.headers)
    const repeated = new Headers(second?.headers)
    expect(forwarded.get("x-finnor-read-lock-retry")).toBe("once")
    expect(repeated.has("x-finnor-read-lock-retry")).toBe(false)
    for (const header of ["authorization", "x-finnor-read-deadline-at", "x-correlation-id"]) {
      expect(repeated.get(header)).toBe(forwarded.get(header))
    }
  })

  it("stops a Work read that loses its caller while waiting to retry", async () => {
    const controller = new AbortController()
    const path = "works/11111111-1111-4111-8111-111111111111"
    const paused = new Promise<void>(resolve => {
      const body = new ReadableStream({ cancel() { resolve() } })
      fetchMock.mockResolvedValueOnce(new Response(body, { status: 503, headers: { "x-finnor-read-lock-retry": "once" } }))
    })
    const result = GET(new NextRequest(`http://localhost/api/centropy/${path}`, {
      method: "GET", headers: AUTH, signal: controller.signal,
    }), params(path))
    await paused
    controller.abort()
    expect((await result).status).toBe(499)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("leaves a durable actions submission attached to its delivery owner after disconnect", async () => {
    const controller = new AbortController()
    let finish!: (response: Response) => void
    const result = new Promise<Response>(resolve => { finish = resolve })
    const forwarded = new Promise<RequestInit>(resolve => {
      fetchMock.mockImplementationOnce(async (_url, init) => { resolve(init ?? {}); return result })
    })
    const pending = POST(new NextRequest("http://localhost/api/centropy/actions", {
      method: "POST", headers: { ...AUTH, "x-finnor-read-deadline-at": "1" }, body: "{}", signal: controller.signal,
    }), params("actions"))
    const init = await forwarded
    controller.abort()
    expect(init.signal?.aborted).toBe(false)
    expect(new Headers(init.headers).has("x-finnor-read-deadline-at")).toBe(false)
    expect(new Headers(init.headers).has("x-finnor-read-lock-retry")).toBe(false)
    finish(Response.json({ workId: "original-work" }, { status: 202 }))
    await expect((await pending).json()).resolves.toEqual({ workId: "original-work" })
  })

  it.each([
    "policies/r1-projection", "policies/r1-review", "policies/r1-submit",
    "identification-plans/work", "identification-plans/submit",
    "decision-atlases/context", "decision-atlases/build", "policies/coalition-read",
  ])("forwards the authenticated panel request to its exact owner at %s", async (path) => {
    const body = { workId: "11111111-1111-4111-8111-111111111111" }
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ upstream: "accepted" }), {
      status: 202, headers: { "content-type": "application/json" },
    }))
    const response = await POST(request("POST", path, { headers: AUTH, body }), params(path))
    expect(response.status).toBe(202)
    await expect(response.json()).resolves.toEqual({ upstream: "accepted" })
    expect(fetchMock).toHaveBeenLastCalledWith(`https://os.example.test/api/${path}`, expect.objectContaining({
      method: "POST", body: JSON.stringify(body),
      headers: expect.objectContaining({ authorization: "Bearer caller-token" }),
    }))
  })

  it("forwards a bounded gzip allocation body with the signed caller", async () => {
    const path = "allocations/clear"
    const data = gzipSync(JSON.stringify({ idempotencyKey: "portfolio" }))
    const send = (body: Uint8Array<ArrayBuffer>) => POST(new NextRequest(`http://localhost/api/centropy/${path}`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json", "content-encoding": "gzip" },
      body,
    }), params(path))

    expect((await send(new Uint8Array(data))).status).toBe(200)
    const init = fetchMock.mock.calls.at(-1)?.[1]
    expect(init?.headers).toMatchObject({ ...AUTH, "content-encoding": "gzip" })
    expect(Buffer.from(init?.body as ArrayBuffer)).toEqual(data)
    fetchMock.mockClear()
    expect((await send(new Uint8Array(2 * 1024 * 1024 + 1))).status).toBe(413)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("requires caller authentication for admitted delegated owners", async () => {
    expect((await POST(request("POST", "identification-plans/work", { body: {} }), params("identification-plans/work"))).status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    "policies/synthesize", "policies/replan", "policies/handoff", "policies/r1-not-real",
    "identification-plans/not-real", "decision-atlases/not-real", "policies/coalition-not-real",
  ])("keeps restricted or unknown owner operations closed at %s", async (path) => {
    expect((await POST(request("POST", path, { headers: AUTH, body: {} }), params(path))).status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("keeps only health anonymous and preserves a real caller identity", async () => {
    expect((await GET(request("GET", "health"), params("health"))).status).toBe(200)
    expect(getServiceTokenMock).not.toHaveBeenCalled()
    expect((await GET(request("GET", "me"), params("me"))).status).toBe(401)
    expect((await GET(request("GET", "health", { headers: AUTH }), params("health"))).status).toBe(200)
    const init = fetchMock.mock.calls.at(-1)?.[1] as RequestInit
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer caller-token")
  })

  it("fails closed before the backend for invalid requests and removed product paths", async () => {
    expect((await GET(request("GET", "workspace-config", { headers: AUTH, query: "bad-key=value" }), params("workspace-config"))).status).toBe(400)
    expect((await POST(request("POST", "company-brain/not-real", { headers: AUTH, body: {} }), params("company-brain/not-real"))).status).toBe(404)
    expect((await DELETE(request("DELETE", "workspace-config", { headers: AUTH }), params("workspace-config"))).status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ["GET", CENTROPY_PROXY_READ_TIMEOUT_MS, "workspace-config"],
    ["POST", CENTROPY_PROXY_WRITE_TIMEOUT_MS, "semantic-activity"],
  ])("turns an upstream %s hang into a bounded 504", async (method, timeoutMs, path) => {
    vi.useFakeTimers()
    fetchMock.mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })
    }))
    const pending = method === "GET"
      ? GET(request("GET", path, { headers: AUTH }), params(path))
      : POST(request("POST", path, { headers: AUTH, body: {} }), params(path))
    await vi.advanceTimersByTimeAsync(Number(timeoutMs) + 1)
    expect((await pending).status).toBe(504)
  })

  it("turns upstream connection failure into a stable retryable response", async () => {
    fetchMock.mockRejectedValue(new TypeError("ECONNREFUSED"))
    const response = await GET(request("GET", "workspace-config", { headers: AUTH }), params("workspace-config"))
    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toEqual({ error: "Centropy backend is unavailable" })
  })
})

describe("authenticated exact-version delivery", () => {
  const path = "documents/11111111-1111-4111-8111-111111111111"
  const query = "versionId=22222222-2222-4222-8222-222222222222"
  const digest = "c".repeat(64)
  const headers = { "content-type": "application/pdf", "x-finnor-document-sha256": digest }
  it("delivers a prefix without waiting for the tail and cancels a disconnected reader", async () => {
    const cancel = vi.fn()
    const stream = new ReadableStream({
      start(c) { c.enqueue(Uint8Array.of(1, 2, 3)) },
      cancel,
    })
    fetchMock.mockResolvedValueOnce(new Response(stream, { headers }))
    const response = await GET(request("GET", path, { headers: AUTH, query }), params(path))
    expect(response.headers.get("x-finnor-document-sha256")).toBe(digest)
    expect(response.headers.get("cache-control")).toBe("no-store")
    const reader = response.body!.getReader()
    expect((await reader.read()).value).toEqual(Uint8Array.of(1, 2, 3))
    await reader.cancel()
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it("retains the ingress timeout while waiting for a signed stream to finish", async () => {
    vi.useFakeTimers()
    const cancel = vi.fn()
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { headers }))
    const response = await GET(request("GET", path, { headers: AUTH, query }), params(path))
    const pending = expect(response.arrayBuffer()).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(CENTROPY_PROXY_READ_TIMEOUT_MS + 1)
    await pending
    expect(cancel).toHaveBeenCalledTimes(1)
  })
})

describe("Scoped binary upload", () => {
  const path = "documents/11111111-1111-4111-8111-111111111111/artifact/upload"
  const bytes = new Uint8Array([0, 255, 128, 13, 10])
  const query = "workId=w&inputId=i&expectedHead=h&sha256=" + "d".repeat(64)
  const send = (headers: Record<string, string>) => POST(new NextRequest(
    "http://localhost/api/centropy/" + path + "?" + query,
    { method: "POST", headers, body: bytes },
  ), params(path))
  const binary = { "content-type": "application/octet-stream", "content-length": String(bytes.length) }

  it("streams exact bytes and pins under the signed caller", async () => {
    fetchMock.mockImplementationOnce(async (url, init) => {
      expect(String(url)).toContain("/api/" + path + "?" + query)
      expect(init?.headers).toEqual({ ...AUTH, ...binary, "x-correlation-id": expect.any(String) })
      expect(new Uint8Array(await new Response(init?.body).arrayBuffer())).toEqual(bytes)
      return new Response("{}", { status: 201 })
    })
    expect((await send({ ...AUTH, ...binary })).status).toBe(201)
  })

  it("rejects unsigned, encoded, oversized and JSON requests before forwarding", async () => {
    expect((await send(binary)).status).toBe(401)
    expect((await send({ ...AUTH, ...binary, "content-encoding": "gzip" })).status).toBe(400)
    expect((await send({ ...AUTH, ...binary, "content-length": "10485761" })).status).toBe(413)
    expect((await send({ ...AUTH, ...binary, "content-type": "application/json" })).status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
