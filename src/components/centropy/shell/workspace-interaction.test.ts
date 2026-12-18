import { describe, expect, it } from "vitest"
import { createWorkspaceInteractionStore } from "./workspace-interaction"
import { selectedReplayWorkId } from "./workspace-selection"
import { createWorkspaceVoiceRuntime, type RecognitionLike } from "./workspace-voice"

function recognitionFixture() {
  const instances: TestRecognition[] = []
  class TestRecognition implements RecognitionLike {
    continuous = false
    interimResults = false
    lang = ""
    aborted = false
    onstart: RecognitionLike["onstart"] = null
    onresult: RecognitionLike["onresult"] = null
    onend: RecognitionLike["onend"] = null
    onerror: RecognitionLike["onerror"] = null
    constructor() { instances.push(this) }
    start() { this.onstart?.() }
    stop() { this.onend?.() }
    abort() { this.aborted = true; this.onend?.() }
    result(final: string, partial = "") {
      this.onresult?.({ results: [
        { 0: { transcript: final }, isFinal: true },
        { 0: { transcript: partial }, isFinal: false },
      ] })
    }
  }
  return { instances, detect: () => TestRecognition }
}

describe("route-owned workspace interaction state", () => {
  it("retains only immutable mission inputs while the same Deal's route sources reload", () => {
    const store = createWorkspaceInteractionStore(() => true)
    const owner = { kind: "root" as const, target: "pe_deal:deal-a" }
    const initial = { open: false, objective: "", check: "closing_readiness", mode: "approval" }
    store.enterThread("investigation-a")
    store.enterTargets({ work: "work-a", root: owner.target })
    store.activateRecord("missions:draft", "deal-a", owner, initial)
    store.updateRecord("missions:draft", "deal-a", owner, initial, { open: true, objective: "Complete the Deal review", check: "open_requests", mode: "shadow" })
    const before = store.readRecord("missions:draft")
    store.enterTargets({ work: undefined, root: undefined })
    store.enterThread("investigation-a")
    store.enterTargets({ work: "work-a", root: owner.target })
    store.activateRecord("missions:draft", "deal-a", owner, initial)
    expect(store.readRecord("missions:draft")).toBe(before)
    expect(before?.value).toEqual({ open: true, objective: "Complete the Deal review", check: "open_requests", mode: "shadow" })
    expect(Object.isFrozen(before?.value)).toBe(true)
  })

  it("discards old Work and Deal reviews on identity changes without erasing session Settings", () => {
    const store = createWorkspaceInteractionStore(() => true)
    store.enterThread("investigation-a")
    store.enterTargets({ work: "work-a", root: "deal-a" })
    store.activateRecord("pending:review", "work-a", { kind: "work", target: "work-a" }, { note: "Exact old effect", acknowledged: true })
    store.activateRecord("missions:draft", "deal-a", { kind: "root", target: "deal-a" }, { objective: "Same Deal objective" })
    store.activateRecord("settings:form", "preferences", { kind: "session" }, { body: { density: "compact" } })
    store.enterTargets({ work: "work-b", root: "deal-a" })
    expect(store.readRecord("pending:review")).toBeUndefined()
    expect(store.readRecord("missions:draft")?.value).toEqual({ objective: "Same Deal objective" })
    store.enterTargets({ root: "deal-b" })
    expect(store.readRecord("missions:draft")).toBeUndefined()
    store.enterThread("investigation-b")
    store.enterThread("investigation-a")
    expect(store.readRecord("pending:review")).toBeUndefined()
    expect(store.readRecord("settings:form")?.value).toEqual({ body: { density: "compact" } })
  })

  it("never revives an abandoned control's inputs or acknowledgement after choosing another operation", () => {
    const store = createWorkspaceInteractionStore(() => true)
    const owner = { kind: "session" as const }
    store.activateRecord("settings:form", "operation-a:path-a", owner, { body: { title: "Private draft" }, ack: true })
    store.activateRecord("settings:form", "operation-b:path-b", owner, { body: {}, ack: false })
    store.activateRecord("settings:form", "operation-a:path-a", owner, { body: {}, ack: false })
    expect(store.readRecord("settings:form")?.value).toEqual({ body: {}, ack: false })
  })

  it("settles an unchanged remounted form, but never clears a newer draft or a changed target", () => {
    const store = createWorkspaceInteractionStore(() => true)
    const owner = { kind: "work" as const, target: "work-a" }, initial = { note: "Reviewed note", ack: true }
    store.enterThread("investigation-a")
    store.enterTargets({ work: owner.target })
    store.activateRecord("pending:review", "effect-a:hash-a", owner, initial)
    const first = store.captureRecord("pending:review", "effect-a:hash-a", owner)
    store.activateRecord("pending:review", "effect-a:hash-a", owner, { note: "", ack: false })
    expect(store.completeRecord(first, { note: "", ack: false })).toBe(true)
    const older = store.captureRecord("pending:review", "effect-a:hash-a", owner)
    store.updateRecord("pending:review", "effect-a:hash-a", owner, initial, { note: "Newer unsent note", ack: true })
    expect(store.completeRecord(older, { note: "", ack: false })).toBe(false)
    expect(store.readRecord("pending:review")?.value).toEqual({ note: "Newer unsent note", ack: true })
    const previousHash = store.captureRecord("pending:review", "effect-a:hash-a", owner)
    store.activateRecord("pending:review", "effect-a:hash-b", owner, { note: "", ack: false })
    expect(store.completeRecord(previousHash, { note: "Old effect", ack: true })).toBe(false)
  })

  it("keeps an exact unresolved operation locked through A to B to A and lets only its own completion unlock it", () => {
    const store = createWorkspaceInteractionStore(() => true)
    const owner = { kind: "work" as const, target: "work-a" }
    store.enterThread("investigation-a"); store.enterTargets({ work: "work-a" })
    const request = store.beginOperation("retry", "work-a", owner, "original-idempotency-key")!
    store.enterThread("investigation-b"); store.enterTargets({ work: "work-b" })
    store.enterThread("investigation-a"); store.enterTargets({ work: "work-a" })
    expect(store.readOperation("retry", "work-a", owner)?.detail).toBe("original-idempotency-key")
    expect(store.beginOperation("retry", "work-a", owner, "different-key")).toBeNull()
    expect(store.finishOperation(request)).toBe(true)
    const next = store.beginOperation("retry", "work-a", owner, "new-attempt")!
    expect(store.finishOperation(request)).toBe(false)
    expect(store.readOperation("retry", "work-a", owner)).toBe(next)
  })

  it("purges secondary drafts and pending locks at revocation and rejects old completion tokens", () => {
    let current = true
    const store = createWorkspaceInteractionStore(() => current), owner = { kind: "session" as const }
    const supplied = { body: { employee: { title: "Private role draft" } }, review: { path: "user-prefs", acknowledged: true } }
    store.activateRecord("settings:form", "settings-operation", owner, supplied)
    supplied.body.employee.title = "An external object changed"
    const value = store.readRecord("settings:form")?.value as typeof supplied
    expect(value.body.employee.title).toBe("Private role draft")
    expect(Object.isFrozen(value.body.employee)).toBe(true)
    const completion = store.captureRecord("settings:form", "settings-operation", owner)
    const operation = store.beginOperation("settings:write", "settings-operation", owner)
    current = false
    expect(store.readRecord("settings:form")).toBeUndefined()
    store.clear()
    expect(store.completeRecord(completion, supplied)).toBe(false)
    expect(store.finishOperation(operation)).toBe(false)
    expect(store.beginOperation("settings:write", "settings-operation", owner)).toBeNull()
  })

  it("forgets an older Work selection after another Investigation and browser back", () => {
    const store = createWorkspaceInteractionStore(() => true)
    store.enterThread("investigation-a")
    store.updateControl("responseWork", { threadId: "investigation-a", workId: "older-work-a" })
    store.updateControl("replayWork", { threadId: "investigation-a", workId: "older-work-a" })
    store.enterThread("investigation-b")
    store.enterThread("investigation-a")
    expect(store.readControl("responseWork")).toBeNull()
    expect(store.readControl("replayWork")).toBeNull()
  })

  it("keeps the exact draft and Work when the same Investigation opens WORLD and returns", () => {
    const store = createWorkspaceInteractionStore(() => true)
    store.enterThread("investigation-a")
    store.updateDraft({ value: "Check the revised covenant", channel: "voice" })
    store.updateControl("responseWork", { threadId: "investigation-a", workId: "selected-work-a" })
    store.updateControl("redirect", { threadId: "investigation-a", workId: "selected-work-a", objectiveId: "objective-a" })
    store.setPane("canvas")
    store.enterThread("investigation-a")
    store.enterThread("investigation-a")
    expect(store.readDraft()).toEqual({ value: "Check the revised covenant", channel: "voice" })
    expect(store.readControl("responseWork")).toEqual({ threadId: "investigation-a", workId: "selected-work-a" })
    expect(store.readControl("redirect")).toEqual({ threadId: "investigation-a", workId: "selected-work-a", objectiveId: "objective-a" })
    expect(store.readPane()).toBe("canvas")
  })

  it("carries an accepted Work into its newly created Investigation, but cannot adopt an unrelated one", () => {
    const store = createWorkspaceInteractionStore(() => true)
    store.enterThread(null)
    store.updateControl("responseWork", { threadId: "created-investigation", workId: "accepted-work" })
    store.adoptCreatedThread("unrelated-investigation")
    expect(store.readThread()).toBeNull()
    store.adoptCreatedThread("created-investigation")
    store.enterThread("created-investigation")
    expect(store.readControl("responseWork")).toEqual({ threadId: "created-investigation", workId: "accepted-work" })
  })

  it("rejects late writes from a closed session and clears private interaction state", () => {
    let current = true
    const store = createWorkspaceInteractionStore(() => current)
    store.enterThread("investigation-a")
    store.updateDraft({ value: "Private draft" })
    store.updateControl("responseWork", { threadId: "investigation-a", workId: "work-a" })
    current = false
    store.clear()
    store.updateDraft({ value: "Late response must not resurrect this" })
    store.updateControl("responseWork", { threadId: "investigation-a", workId: "work-a" })
    store.enterThread("investigation-a")
    expect(store.readDraft()).toEqual({ value: "", channel: "text" })
    expect(store.readControl("responseWork")).toBeNull()
    expect(store.readThread()).toBeUndefined()
  })

  it("never substitutes remembered replay for a URL naming another Work", () => {
    const remembered = { threadId: "investigation-a", workId: "work-a" }
    expect(selectedReplayWorkId("work-b", "work-a", "investigation-a", remembered)).toBeNull()
    expect(selectedReplayWorkId(null, "work-b", "investigation-a", remembered)).toBeNull()
    expect(selectedReplayWorkId(null, "work-a", "investigation-b", remembered)).toBeNull()
    expect(selectedReplayWorkId("work-a", "work-a", "investigation-a", null)).toBe("work-a")
    expect(selectedReplayWorkId(null, "work-a", "investigation-a", remembered)).toBe("work-a")
  })

  it.each(["accepted", "failed"] as const)("a delayed %s submission cannot overwrite the next page's draft", async outcome => {
    const store = createWorkspaceInteractionStore(() => true)
    store.enterThread("investigation-a")
    store.updateDraft({ value: "Old submitted draft", channel: "voice" })
    const submission = store.beginDraftSubmission()!
    let settle!: () => void
    let mounted = true
    const completed = new Promise<void>(resolve => { settle = resolve })
      .then(() => store.finishDraftSubmission(submission, outcome, mounted))
    mounted = false
    store.enterThread("investigation-b")
    store.updateDraft({ value: "New page's unfinished voice draft", channel: "voice" })
    settle()
    expect(await completed).toBe(false)
    expect(store.readDraft()).toEqual({ value: "New page's unfinished voice draft", channel: "voice" })
  })

  it("a verified new-thread adoption may complete its unchanged draft after the old page detaches", () => {
    const store = createWorkspaceInteractionStore(() => true)
    store.enterThread(null)
    store.updateDraft({ value: "New Investigation request", channel: "voice" })
    const submission = store.beginDraftSubmission()!
    store.updateControl("responseWork", { threadId: "created-investigation", workId: "accepted-work" })
    store.adoptCreatedThread("created-investigation")
    store.enterThread("created-investigation")
    expect(store.finishDraftSubmission(submission, "accepted", false)).toBe(true)
    expect(store.readDraft()).toEqual({ value: "", channel: "text" })
  })

  it("restores a failed unchanged draft, but never after a thread round trip or a newer edit", () => {
    const store = createWorkspaceInteractionStore(() => true)
    store.enterThread("investigation-a")
    store.updateDraft({ value: "Retry this voice instruction", channel: "voice" })
    const first = store.beginDraftSubmission()!
    expect(store.finishDraftSubmission(first, "failed", true)).toBe(true)
    expect(store.readDraft()).toEqual({ value: "Retry this voice instruction", channel: "voice" })
    const second = store.beginDraftSubmission()!
    store.enterThread("investigation-b")
    store.enterThread("investigation-a")
    expect(store.finishDraftSubmission(second, "failed", true)).toBe(false)
    store.updateDraft({ value: "Third instruction" })
    const third = store.beginDraftSubmission()!
    store.updateDraft({ value: "A new draft" })
    store.updateDraft({ value: "" })
    expect(store.finishDraftSubmission(third, "failed", true)).toBe(false)
    expect(store.readDraft().value).toBe("")
    store.updateDraft({ value: "Detached submission" })
    const detached = store.beginDraftSubmission()!
    expect(store.finishDraftSubmission(detached, "failed", false)).toBe(false)
    expect(store.readDraft().value).toBe("")
  })

  it("an adopted submission cannot reset dictation started in the new Investigation", () => {
    const store = createWorkspaceInteractionStore(() => true)
    const fixture = recognitionFixture()
    store.enterThread(null)
    store.updateDraft({ value: "Create this Investigation" })
    const submission = store.beginDraftSubmission()!
    store.updateControl("responseWork", { threadId: "created-investigation", workId: "accepted-work" })
    store.adoptCreatedThread("created-investigation")
    store.enterThread("created-investigation")
    const voice = store.getVoiceRuntime(() => createWorkspaceVoiceRuntime(store, fixture.detect))
    voice.toggle()
    expect(store.finishDraftSubmission(submission, "accepted", false)).toBe(false)
    expect(voice.readSnapshot().phase).toBe("listening")
    expect(fixture.instances[0]!.aborted).toBe(false)
  })

  it("continues active dictation across detached route subscribers, including partial and final state", () => {
    const store = createWorkspaceInteractionStore(() => true)
    const fixture = recognitionFixture()
    store.enterThread("investigation-a")
    store.updateDraft({ value: "Please check" })
    const voice = store.getVoiceRuntime(() => createWorkspaceVoiceRuntime(store, fixture.detect))
    const detach = voice.subscribe(() => {})
    voice.toggle()
    const recognition = fixture.instances[0]!
    recognition.result("the covenant", "and")
    detach()
    store.enterThread("investigation-a")
    const resumed = store.getVoiceRuntime(() => createWorkspaceVoiceRuntime(store, fixture.detect))
    expect(resumed.readSnapshot()).toMatchObject({ phase: "listening", partial: "and" })
    expect(recognition.aborted).toBe(false)
    recognition.result("the covenant and repayment", "terms")
    expect(store.readDraft()).toEqual({ value: "Please check the covenant and repayment", channel: "voice" })
    expect(resumed.readSnapshot().partial).toBe("terms")
    resumed.toggle()
    expect(resumed.readSnapshot()).toEqual({ phase: "final", partial: "", error: null })
    expect(fixture.instances).toHaveLength(1)
  })

  it("Escape after navigation restores the exact original draft and fences late voice results", () => {
    const store = createWorkspaceInteractionStore(() => true)
    const fixture = recognitionFixture()
    store.enterThread("investigation-a")
    store.updateDraft({ value: "  Existing unsent draft  ", channel: "text" })
    const voice = store.getVoiceRuntime(() => createWorkspaceVoiceRuntime(store, fixture.detect))
    voice.toggle()
    const recognition = fixture.instances[0]!
    recognition.result("dictated addition", "unfinished")
    const lateResult = recognition.onresult!
    store.enterThread("investigation-a")
    store.getVoiceRuntime(() => createWorkspaceVoiceRuntime(store, fixture.detect)).interrupt()
    lateResult({ results: [{ 0: { transcript: "Late private result" }, isFinal: true }] })
    expect(store.readDraft()).toEqual({ value: "  Existing unsent draft  ", channel: "text" })
    expect(voice.readSnapshot()).toEqual({ phase: "idle", partial: "", error: null })
    expect(recognition.aborted).toBe(true)
  })

  it("ends active recognition at a session boundary and cannot resurrect private transcripts", () => {
    let current = true
    const store = createWorkspaceInteractionStore(() => current)
    const fixture = recognitionFixture()
    const voice = store.getVoiceRuntime(() => createWorkspaceVoiceRuntime(store, fixture.detect))
    voice.toggle()
    const recognition = fixture.instances[0]!
    recognition.result("Private transcript")
    const lateResult = recognition.onresult!
    current = false
    store.clear()
    lateResult({ results: [{ 0: { transcript: "Late private transcript" }, isFinal: true }] })
    voice.toggle()
    expect(recognition.aborted).toBe(true)
    expect(store.readDraft()).toEqual({ value: "", channel: "text" })
    expect(voice.readSnapshot()).toEqual({ phase: "idle", partial: "", error: null })
    expect(fixture.instances).toHaveLength(1)
  })
})
