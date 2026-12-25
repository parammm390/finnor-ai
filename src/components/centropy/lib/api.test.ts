import { afterEach, expect, it, vi } from "vitest"

const rejectAccess = vi.hoisted(() => vi.fn())

vi.mock("./centropy-auth", () => ({
  getCurrentAccessToken: () => "caller-token",
  getCurrentSessionKey: () => "unchanged-signed-session",
  getCurrentAccessGeneration: () => 0,
  rejectCurrentWorkspaceAccess: rejectAccess,
}))

import { centropyDownload, centropyGet, centropyPost, centropyPostRead, uploadWorkFile } from "./api"
import { onBusinessInvalidation, publishBusinessInvalidation } from "./business-invalidation"
import { getPrivateReadGeneration } from "./private-read-generation"

afterEach(() => { vi.unstubAllGlobals(); rejectAccess.mockClear() })

// Regression: f1f80f8f
it("withholds a closing file on missing evidence, corruption or a scope change after transfer", async () => {
  const send = vi.fn<typeof fetch>()
  const createElement = vi.fn()
  vi.stubGlobal("document", { createElement })
  vi.stubGlobal("fetch", send)
  const path = "works/" + crypto.randomUUID()
  const input = crypto.randomUUID(), execution = crypto.randomUUID()
  const headers = {
    "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "x-finnor-closing-query": execution,
    "x-finnor-document-sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  }
  let current = true
  const beforePublication = vi.fn(async () => { current = false })
  const get = () => centropyDownload(path, "close.docx", { input, export: "deal-memo" }, {
    isCurrent: () => current, beforePublication,
  })
  for (const missing of ["x-finnor-closing-query", "x-finnor-document-sha256"]) {
    const incomplete = new Headers(headers)
    incomplete.delete(missing)
    send.mockResolvedValueOnce(new Response("abc", { headers: incomplete }))
    await expect(get()).rejects.toMatchObject({ status: 502, retryable: false })
  }
  send.mockResolvedValueOnce(new Response("changed", { headers }))
  await expect(get()).rejects.toMatchObject({ status: 409, retryable: false })
  expect(beforePublication).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(new Response("abc", { headers }))
  await expect(get()).rejects.toMatchObject({ status: 401, retryable: false })
  expect(beforePublication).toHaveBeenCalledTimes(1)
  expect(createElement).not.toHaveBeenCalled()
})

it("recovers a timed-out identity read and a first page, without replaying a submission or a refusal", async () => {
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal("fetch", send)
  for (const path of ["me", "threads"]) {
    send.mockResolvedValueOnce(Response.json({ error: "Timeout" }, { status: 504 }))
      .mockResolvedValueOnce(Response.json({ ready: path }))
    await expect(centropyGet(path)).resolves.toEqual({ ready: path })
  }
  send.mockResolvedValueOnce(Response.json({}, { status: 403 }))
    .mockResolvedValueOnce(Response.json({}, { status: 504 }))
  await expect(centropyGet("threads")).rejects.toMatchObject({ status: 403 })
  await expect(centropyPost("actions", {})).rejects.toMatchObject({ status: 504 })
  expect(send).toHaveBeenCalledTimes(6)
})

it("binds Office bytes to the selected input, head, digest and returned version", async () => {
  const id = crypto.randomUUID(), next = crypto.randomUUID()
  const scope = {workId:crypto.randomUUID(),inputId:crypto.randomUUID(),documentId:id,expectedHead:crypto.randomUUID()}
  const bytes = Uint8Array.of(0,128,255,80,75)
  const file = new File([bytes], "test.xlsx")
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, opts) => {
    const u = new URL(String(url), "https://test.invalid")
    expect(u.pathname).toBe("/api/centropy/documents/"+id+"/artifact/upload")
    expect(u.searchParams.get("expectedHead")).toBe(scope.expectedHead)
    expect(new Uint8Array(opts!.body as ArrayBuffer)).toEqual(bytes)
    expect(new Headers(opts?.headers).get("content-type")).toBe("application/octet-stream")
    return Response.json({...scope,version:{id:next,byte_sha256:u.searchParams.get("sha256")}}, {status:201})
  })
  vi.stubGlobal("fetch",send)
  expect(await uploadWorkFile(scope,file,()=>true)).toBe(next)
  await expect(uploadWorkFile(scope,file,()=>false)).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(1)
  send.mockResolvedValueOnce(Response.json({...scope,version:{id:next,byte_sha256:"mismatch"}}))
  await expect(uploadWorkFile(scope,file,()=>true)).rejects.toThrow(/verify/)
})

it.each([true, false, undefined])("publishes Work invalidation unless actions confirms conversationOnly=%s", async conversationOnly => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ conversationOnly }, { status: 201 })))
  const invalidate = vi.fn()
  const removeListener = onBusinessInvalidation(invalidate)
  const generation = getPrivateReadGeneration()
  try {
    await centropyPost("actions", { instruction: "Continue" })
    expect(getPrivateReadGeneration()).toBe(generation + 1)
    if (conversationOnly === true) expect(invalidate).not.toHaveBeenCalled()
    else expect(invalidate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      tags: expect.arrayContaining(["work", "authority", "company-brain", "semantic-activity"]), path: "actions", source: "mutation",
    }))
  } finally {
    removeListener()
  }
})

it.each(["projection", "institution-read"])("reobserves %s after a transient HTTP 500", async operation => {
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: "Temporary read failure" }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ revision: "observed" }))
  vi.stubGlobal("fetch", transport)
  const input = operation === "projection"
    ? { root: { entityType: "pe_deal", entityId: "11111111-1111-4111-8111-111111111111" } }
    : { workId: "11111111-1111-4111-8111-111111111111", purpose: "WORK_OBSERVATION" }
  await expect(centropyPostRead(`company-brain/${operation}`, input, {
    signal: new AbortController().signal, isCurrent: () => true,
  })).resolves.toEqual({ revision: "observed" })
  expect(transport).toHaveBeenCalledTimes(2)
  expect(transport.mock.calls.map(([url, init]) => [
    url, new Headers(init?.headers).get("authorization"), init?.body,
  ])).toEqual(Array.from({ length: 2 }, () => [
    `/api/centropy/company-brain/${operation}`, "Bearer caller-token", JSON.stringify(input),
  ]))
})

it.each([
  { status: 403, current: true, aborted: false, attempts: 1 },
  { status: 404, current: true, aborted: false, attempts: 1 },
  { status: 500, current: false, aborted: false, attempts: 1 },
  { status: 500, current: true, aborted: true, attempts: 1 },
  { status: 500, current: true, aborted: false, attempts: 2 },
])("bounds read recovery for HTTP $status (current=$current, aborted=$aborted)", async ({ status, current, aborted, attempts }) => {
  const controller = new AbortController()
  let scopeCurrent = true
  const transport = vi.fn<typeof fetch>().mockImplementation(async () => {
    scopeCurrent = current
    if (aborted) controller.abort()
    return Response.json({ error: "Read unavailable" }, { status })
  })
  vi.stubGlobal("fetch", transport)
  await expect(centropyPostRead("company-brain/institution-read", {}, {
    signal: controller.signal, isCurrent: () => scopeCurrent,
  })).rejects.toMatchObject({ status: aborted ? 0 : status })
  expect(transport).toHaveBeenCalledTimes(attempts)
})

it("does not start a read after its Work scope closed", async () => {
  const transport = vi.fn<typeof fetch>()
  vi.stubGlobal("fetch", transport)
  await expect(centropyPostRead("company-brain/institution-read", {}, {
    signal: new AbortController().signal, isCurrent: () => false,
  })).rejects.toMatchObject({ status: 401, retryable: false })
  expect(transport).not.toHaveBeenCalled()
})

it("keeps a shared signed POST alive for the remaining reader", async () => {
  let finish!: (response: Response) => void
  const reply = new Promise<Response>(resolve => { finish = resolve })
  const transport = vi.fn<typeof fetch>().mockReturnValue(reply)
  vi.stubGlobal("fetch", transport)
  const leaving = new AbortController(), staying = new AbortController()
  const input = { root: { entityType: "pe_deal", entityId: "11111111-1111-4111-8111-111111111111" } }
  const start = (signal: AbortSignal) => centropyPostRead("company-brain/projection", input, { signal, isCurrent: () => true })
  const one = start(leaving.signal)
  const two = start(staying.signal)
  leaving.abort()
  await expect(one).rejects.toMatchObject({ details: { code: "REQUEST_ABORTED" } })
  expect(transport).toHaveBeenCalledTimes(1)
  expect(transport.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
  finish(Response.json({ root: input.root }))
  await expect(two).resolves.toEqual({ root: input.root })
})

it("aborts the abandoned Work fetch and lets a new reader start fresh", async () => {
  const transport = vi.fn<typeof fetch>()
    .mockImplementationOnce(async (_url, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
    }))
    .mockResolvedValueOnce(Response.json({ revision: "current" }))
  vi.stubGlobal("fetch", transport)
  const one = new AbortController(), two = new AbortController()
  const path = "works/11111111-1111-4111-8111-111111111111"
  const first = centropyGet(path, undefined, one.signal)
  const second = centropyGet(path, undefined, two.signal)
  one.abort()
  expect(transport.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
  two.abort()
  await Promise.all([
    expect(first).rejects.toMatchObject({ details: { code: "REQUEST_ABORTED" } }),
    expect(second).rejects.toMatchObject({ details: { code: "REQUEST_ABORTED" } }),
  ])
  expect(transport.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  await expect(centropyGet(path)).resolves.toEqual({ revision: "current" })
  expect(transport).toHaveBeenCalledTimes(2)
})

it("refuses to use read recovery for a mutation", async () => {
  const transport = vi.fn<typeof fetch>()
  vi.stubGlobal("fetch", transport)
  await expect(centropyPostRead("company-brain/program-submit", {}, {
    signal: new AbortController().signal, isCurrent: () => true,
  })).rejects.toThrow("Expected a registered read operation")
  expect(transport).not.toHaveBeenCalled()
})

it.each(["acknowledged mutation", "business event"] as const)("rereads current state after %s while retaining concurrent-read sharing", async trigger => {
  let finishOld!: (response: Response) => void
  let finishCurrent!: (response: Response) => void
  const oldResponse = new Promise<Response>(resolve => { finishOld = resolve })
  const currentResponse = new Promise<Response>(resolve => { finishCurrent = resolve })
  let reads = 0
  const reply = (revision: string) => new Response(JSON.stringify({ revision }), {
    headers: { "content-type": "application/json" },
  })
  const transport = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer caller-token")
    if (String(_url).endsWith("/company-brain/program-submit")) return reply("acknowledged")
    reads++
    return reads === 1 ? oldResponse : currentResponse
  })
  vi.stubGlobal("fetch", transport)
  const input = { workId: "11111111-1111-4111-8111-111111111111" }
  const before = centropyPost("company-brain/program-projection", input)
  const concurrentBefore = centropyPost("company-brain/program-projection", input)
  try {
    expect(reads).toBe(1)
    if (trigger === "acknowledged mutation")
      await centropyPost("company-brain/program-submit", { instruction: "Recompute the current Work" })
    else publishBusinessInvalidation({ tags: ["work"], source: "business-event" })

    const after = centropyPost("company-brain/program-projection", input)
    expect(reads).toBe(2)
    finishOld(reply("before-change"))
    expect(await before).toEqual({ revision: "before-change" })
    expect(await concurrentBefore).toEqual({ revision: "before-change" })
    const concurrentAfter = centropyPost("company-brain/program-projection", input)
    expect(reads).toBe(2)
    finishCurrent(reply("after-change"))
    expect(await after).toEqual({ revision: "after-change" })
    expect(await concurrentAfter).toEqual({ revision: "after-change" })
  } finally {
    finishOld(reply("before-change"))
    finishCurrent(reply("after-change"))
    await Promise.allSettled([before, concurrentBefore])
  }
})

it.each([
  { status: 401, denied: false, closesWorkspace: false },
  { status: 403, denied: false, closesWorkspace: false },
  { status: 401, denied: true, closesWorkspace: true },
  { status: 403, denied: true, closesWorkspace: true },
])("only an explicit identity denial closes the workspace ($status, marker=$denied)", async ({ status, denied, closesWorkspace }) => {
  const response = new Response(JSON.stringify({ error: "Current route not authorized" }), {
    status,
    headers: { "content-type": "application/json", ...(denied ? { "x-finnor-identity-state": "denied" } : {}) },
  })
  const transport = vi.fn<typeof fetch>().mockResolvedValue(response)
  vi.stubGlobal("fetch", transport)
  await expect(centropyPost("company-brain/institution-link-projection", {
    workId: "11111111-1111-4111-8111-111111111111",
  })).rejects.toMatchObject({ status })
  expect(transport).toHaveBeenCalledTimes(1)
  expect(new Headers(transport.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer caller-token")
  if (closesWorkspace) expect(rejectAccess).toHaveBeenCalledExactlyOnceWith("caller-token", 0)
  else expect(rejectAccess).not.toHaveBeenCalled()
})
