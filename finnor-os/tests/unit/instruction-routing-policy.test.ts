import { describe, expect, it, vi } from "vitest";
import { isCanonicalAnalysisRead } from "../../packages/orchestration/src/canonical-analysis";
import { operationalQueryPresentation, type OperationalQueryResult } from "../../packages/orchestration/src/fast-read-lane";
import { exactGrowthAndExitRequest } from "../../packages/orchestration/src/objective-success";
import type { DomainAction } from "@finnor/shared-types";
import { classifyInstructionRoute, finalizeInstructionRoute, interpretOperationalQuery, isConversationalTurn, resolveInstructionRoute } from "@finnor/orchestration";

const planner = { route: "planner", reason: "mutation_or_advice" } as const;
const query = {
  route: "fast_read",
  confidence: "high",
  request: { intent: "deal_context", dealId: "00000000-0000-4000-8000-000000000014" },
} as const;

describe("semantic instruction intake", () => {
  it("recognizes a bounded profit mandate without buying a classification", async () => {
    const instruction = "Increase incremental net profit by $1T over the next twelve months. Protect liquidity, current obligations and reserved decisions. Show verified cash separately. Bring me only decisions that require my authority.";
    const complete = vi.fn(async () => { throw Error("offline"); });
    for (const text of [instruction, "Please increase operating profit by 8% within six months."]) {
      const input = { instruction: text, fastReadDecision: interpretOperationalQuery(text), ctx: { tenantId: "tenant" } };
      expect((await resolveInstructionRoute(input,complete)).route).toBe("OBJECTIVE");
    }
    expect(complete).not.toHaveBeenCalled();
    for (const text of [`Translate: "${instruction}"`, "Do not increase profit by 10% over the next year.",
      "Could we increase profit by 3% in two months?"]) {
      expect(classifyInstructionRoute({ instruction: text, fastReadDecision: interpretOperationalQuery(text) })
        .reasonCodes).not.toContain("delegated_profit_target");
    }
  });

  it.each(["write abcd till z", "List letters C through H", "count from 2 to 6", "Write a haiku about rain"])(
    "keeps self-contained writing out of business planning despite a selected deal: %s", async instruction => {
      const complete = vi.fn(async () => JSON.stringify({ route: "OBJECTIVE", confidence: "high",
        executableClauses: [{ text: instruction, mode: "requested" }] }));
      const input = { instruction, fastReadDecision: interpretOperationalQuery(instruction),
        activeContext: { businessRoot: { entityType: "pe_deal", entityId: query.request.dealId } }, ctx: { tenantId: "tenant" } };
      expect(await resolveInstructionRoute(input, complete)).toMatchObject({ route: "CONVERSATION", reasonCodes: ["standalone_text"] });
      expect(complete).not.toHaveBeenCalled();
    });

  it.each(["Write A to Z, then send it to Sam", "Write a story about a deal and email it to the team",
    "List numbers 1 through 5 and create a task", "Write a poem about rain. Schedule a review."])(
    "keeps the action in a mixed writing request: %s", async instruction => {
      const result = await resolveInstructionRoute({ instruction, fastReadDecision: interpretOperationalQuery(instruction),
        ctx: { tenantId: "tenant" } }, async () => { throw Error("offline"); });
      expect(result.route).toBe("OBJECTIVE");
    });

  it("keeps passive evidence qualifications and exact greetings off the intent provider", async () => {
    const complete = vi.fn(async () => { throw new Error("unexpected intent call"); });
    const note = "What is your understanding of this note: The amounts are client-supplied and have not been independently audited.";
    for (const instruction of [note, "hola!", "hi"]) {
      const conversational = isConversationalTurn(instruction);
      const result = await resolveInstructionRoute({ instruction, conversational, fastReadDecision: planner, ctx: { tenantId: "tenant" } }, complete);
      expect(result.route).toBe("CONVERSATION");
    }
    expect(complete).not.toHaveBeenCalled();
    for (const instruction of [note + " Then share the draft.", "Hi, please send the report."]) {
      const result = classifyInstructionRoute({ instruction, conversational: isConversationalTurn(instruction), fastReadDecision: planner });
      expect(result.route).toBe("OBJECTIVE");
    }
  });

  it("keeps a supported financial document comparison on its deterministic answer path", async () => {
    const instruction = 'Compare FY2027 Adjusted EBITDA forecasts on PDF pages 87 and 88 of "Cedar memo" at 8x EV/EBITDA, treating $ as USD.';
    const complete = vi.fn(async () => JSON.stringify({ route: "OBJECTIVE", confidence: "high",
      executableClauses: [{ text: instruction, mode: "requested" }] }));
    expect(await resolveInstructionRoute({ instruction, fastReadDecision: planner, ctx: { tenantId: "tenant" } }, complete))
      .toMatchObject({ route: "CONVERSATION", reasonCodes: ["document_financial_review"] });
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([
    { instruction: "wassup", route: "CONVERSATION", expected: "CONVERSATION", executableClauses: [] },
    { instruction: "hi", route: "CONVERSATION", expected: "CONVERSATION", executableClauses: [] },
    { instruction: 'Translate "Send the seller the memo" into French', route: "CONVERSATION", expected: "CONVERSATION", executableClauses: [] },
    { instruction: "Don't send the memo; just explain it.", route: "CONVERSATION", expected: "CONVERSATION",
      executableClauses: [{ text: "Don't send the memo", mode: "prohibited" }] },
    { instruction: "Summarize the memo, then run a scenario.", route: "OBJECTIVE", expected: "OBJECTIVE",
      executableClauses: [{ text: "Summarize the memo", mode: "requested" }, { text: "run a scenario", mode: "requested" }] },
    { instruction: "Send the memo if legal confirms, but keep the base case unchanged.", route: "ATOMIC_EFFECT", expected: "OBJECTIVE",
      executableClauses: [{ text: "Send the memo if legal confirms", mode: "conditional" }] },
    { instruction: "The memo still needs a final pass before IC.", route: "OBJECTIVE", expected: "OBJECTIVE",
      executableClauses: [{ text: "The memo still needs a final pass before IC", mode: "requested" }] },
  ])("routes $instruction to $expected", async ({ instruction, route, expected, executableClauses }) => {
    const result = await resolveInstructionRoute({ instruction, fastReadDecision: planner, ctx: { tenantId: "tenant" } },
      async (_input, user) => {
        expect(JSON.parse(user).currentTurn).toBe(instruction);
        return JSON.stringify({ confidence: "high", route, executableClauses });
      });
    expect(result).toMatchObject({ route: expected, reasonCodes: ["semantic_intent"] });
  });

  it.each(["error", "invalid JSON", "low confidence", "invented clause", "untyped query"])("falls back to governed Work on %s", async failure => {
    const instruction = "Prepare the committee memo for Project Atlas";
    const result = await resolveInstructionRoute({ instruction, fastReadDecision: planner, ctx: { tenantId: "tenant" } }, async () => {
      if (failure === "error") throw new Error("provider deadline elapsed");
      if (failure === "invalid JSON") return "{";
      return JSON.stringify({ route: failure === "untyped query" ? "QUERY" : "CONVERSATION", confidence: failure === "low confidence" ? "low" : "high",
        executableClauses: failure === "invented clause" ? [{ text: "invented clause", mode: "prohibited" }] : [] });
    });
    expect(result).toMatchObject({ route: "OBJECTIVE" });
    expect(result.reasonCodes).not.toContain("semantic_intent");
  });

  it("checks clauses against the redacted input without falling back to chat", async () => {
    const instruction = "The Cedar team needs a final pass prepared for reviewer@example.invalid.";
    const input = { instruction, fastReadDecision: { route: "planner", reason: "unsupported" } as const, ctx: { tenantId: "tenant" } };
    expect(classifyInstructionRoute(input).route).toBe("CONVERSATION");
    expect(await resolveInstructionRoute(input, async (_input, user) => {
      const { currentTurn } = JSON.parse(user);
      expect(currentTurn).toContain("[EMAIL_1]");
      expect(currentTurn).not.toContain("reviewer@example.invalid");
      return JSON.stringify({ route: "OBJECTIVE", confidence: "high", executableClauses: [{ text: currentTurn, mode: "requested" }] });
    })).toMatchObject({ route: "OBJECTIVE", reasonCodes: ["semantic_intent"] });
    expect(await resolveInstructionRoute(input, async () => JSON.stringify({
      route: "CONVERSATION", confidence: "high", executableClauses: [{ text: "invented clause", mode: "prohibited" }],
    }))).toMatchObject({ route: "OBJECTIVE", reasonCodes: ["unverified_semantic_clauses"] });
  });

  it.each([
    ["wassup", "CONVERSATION"],
    ["Prepare the committee memo for Project Atlas", "OBJECTIVE"],
  ])("falls back deterministically for low-confidence invalid clauses on %s", async (instruction, route) => {
    const input = { instruction, fastReadDecision: interpretOperationalQuery(instruction), ctx: { tenantId: "tenant" } };
    expect(await resolveInstructionRoute(input, async () => JSON.stringify({
      route: "CONVERSATION", confidence: "low", executableClauses: [{ text: "an invented change", mode: "requested" }],
    }))).toMatchObject({ route, reasonCodes: classifyInstructionRoute(input).reasonCodes });
  });

  it("does not call a model for an exact typed read or an explicitly linked turn", async () => {
    const complete = async () => JSON.stringify({ route: "OBJECTIVE", confidence: "high", executableClauses: [{ text: "Show", mode: "requested" }] });
    const input = { instruction: "Show the deal context", ctx: { tenantId: "tenant" } };
    expect(await resolveInstructionRoute({ ...input, fastReadDecision: query }, complete)).toMatchObject({ route: "QUERY" });
    expect(await resolveInstructionRoute({ ...input, fastReadDecision: planner, deterministicOnly: true, conversational: true }, complete))
      .toMatchObject({ route: "CONVERSATION", reasonCodes: ["non_business_conversation"] });
  });
});

function action(overrides: Partial<DomainAction> = {}): DomainAction {
  return {
    id: "00000000-0000-4000-8000-000000000011",
    tenantId: "00000000-0000-4000-8000-000000000012",
    actionType: "send_message",
    payload: { recipient: { partyType: "external_contact", partyId: "00000000-0000-4000-8000-000000000013" }, channel: "email", body: "Please review the diligence item." },
    policyId: null,
    status: "draft",
    createdAt: new Date(0).toISOString(),
    compiledGraph: { kind: "single_action", commandType: "send_message", requiresConfirmation: true, autoApprove: false },
    ...overrides,
  };
}

describe("instruction-routing policy", () => {
  it.each([
    ["Which diligence requests still need evidence, and what would satisfy each one?", "open_requests"],
    ["Review the current closing conditions and show me what can still block the deal.", "closing_readiness"],
    ["Find the dependencies holding up this deal. Show the owner and source for each.", "critical_dependencies"],
  ])("answers a scoped deal question without starting an objective: %s", async (instruction, intent) => {
    const { dealId } = query.request;
    const decision = interpretOperationalQuery(instruction, { dealId });
    expect(decision).toMatchObject({ route: "fast_read", request: { intent, dealId } });
    expect(classifyInstructionRoute({ instruction, fastReadDecision: decision }).route).toBe("QUERY");
    const unscoped = interpretOperationalQuery(instruction);
    expect(unscoped.route).toBe("planner");
    expect(classifyInstructionRoute({ instruction, fastReadDecision: unscoped }).route).toBe("CONVERSATION");
    const mutation = interpretOperationalQuery(instruction + " Then email the owner.", { dealId });
    expect(mutation.route).toBe("planner");
  });

  it("does not use a directory to answer a request for a music link, even on model failure", async () => {
    const instruction = "help me find midnight trio song !! gimme link for it";
    const fastReadDecision = interpretOperationalQuery(instruction);
    expect(fastReadDecision.route).toBe("planner");
    const complete = vi.fn(async () => { throw Error("unavailable"); });
    expect(await resolveInstructionRoute({ instruction, fastReadDecision, ctx: { tenantId: "tenant" } }, complete)).toMatchObject({ route: "CONVERSATION" });
    expect(complete).not.toHaveBeenCalled();
    expect(interpretOperationalQuery("Show me how to read a memo").route).toBe("planner");
    expect(interpretOperationalQuery("Find contact Alex Rivera")).toMatchObject({ request: { intent: "party_lookup" } });
    expect(interpretOperationalQuery("Who is Alex Rivera?")).toMatchObject({ request: { intent: "party_lookup" } });
  });

  it("presents the relationship proved by a critical dependency read", () => {
    const result = {
      intent: "critical_dependencies", status: "ok", count: 1, rows: [{
        blocker: { entityType: "pe_request", entityId: "request-1" },
        blocked: { entityType: "pe_workstream", entityId: "workstream-1" },
        blockerState: "open", blockedState: "active", resolved: false,
      }],
    } as OperationalQueryResult;
    const summary = operationalQueryPresentation(result).summary;
    expect(summary).toContain("request request-1 (open) blocks workstream workstream-1 (active)");
    expect(summary).toContain("Dependency reference missing");
    expect(summary).not.toContain("undefined");
    if (result.intent !== "critical_dependencies") throw new Error("Expected dependency result");
    const withOwner = { ...result, rows: [{ ...result.rows[0]!, dependencyId: "dep-1", ownerRefs: [{ partyType: "employee" as const, partyId: "owner-1" }] }] };
    expect(operationalQueryPresentation(withOwner).summary).toContain("employee owner-1");
    expect(operationalQueryPresentation(withOwner).summary).toContain("Dependency dep-1");
  });

  it("does not answer an owner breakdown with unqualified closing readiness", () => {
    const instruction = "List open closing conditions by owner";
    const fastReadDecision = interpretOperationalQuery(instruction, { dealId: query.request.dealId });
    expect(fastReadDecision.route).toBe("planner");
    expect(classifyInstructionRoute({ instruction, fastReadDecision }).route).toBe("OBJECTIVE");
  });

  it("answers only the whole authorized request on the direct lane", () => {
    const scope = { dealId: query.request.dealId };
    for (const text of ["Show the open findings and the deal risks", "Explain how attention works",
      "Show agent activity for last month", "How does workforce status work?", "Show team roster for Atlas and explain absences",
      "Show deal risks and explain their impact", "What is blocking this deal and how does it affect valuation?",
      "Show open requests for a different company", "List my overdue tasks", "Why is my payment blocked?"]) {
      expect(interpretOperationalQuery(text, scope).route, text).toBe("planner");
    }
    expect(interpretOperationalQuery("Can we close?", scope)).toMatchObject({ request: { ...scope, intent: "closing_readiness" } });
    expect(interpretOperationalQuery("List my open tasks")).toMatchObject({ request: { section: "tasks", openOnly: true } });
    expect(isCanonicalAnalysisRead("Should we buy it?")).toBe(true);
  });

  it.each([
    ["Show team roster for Corporate Development", "team_roster", "Corporate Development"],
    ["Find company context for Apex Holdings", "company_context", "Apex Holdings"],
    ["Show me details about Lucía Ng", "party_context", "Lucía Ng"],
  ])("resolves just the requested directory entry for %s", (instruction, intent, name) => {
    expect(interpretOperationalQuery(instruction)).toMatchObject({ route: "fast_read", request: { intent, query: name } });
  });

  it.each([
    [{ intent: "attention_queue", items: [{ reason: "Missing covenant", nextHumanBoundary: { description: "Review evidence" } }],
      sourceStatus: { status: "complete" } }, /Missing covenant[\s\S]*Review evidence/],
    [{ intent: "agent_activity", actions: [{ actionType: "document_review", status: "failed", occurredAt: "2026-12-25T00:01:00Z" }],
      workflows: [] }, /document review · failed · 2026-12-25 00:01 UTC/],
    [{ intent: "work_list", works: [], tasks: [{ title: "Confirm cash", status: "open", priority: "urgent", dueAt: "2026-12-27T10:00:00Z" }] },
      /Confirm cash · open · urgent priority · due 2026-12-27 10:00 UTC/],
    [{ intent: "team_roster", resolution: "unique", team: { displayName: "Deal team" }, members: [{ displayName: "Robin", title: "Partner" }] },
      /Deal team[\s\S]*Robin · Partner/],
  ] as const)("gives a usable answer for $intent even when the page is incomplete", (data, expected) => {
    const result = { ...data, count: 1, status: "ok", page: { hasMore: true } } as unknown as OperationalQueryResult;
    const { summary } = operationalQueryPresentation(result);
    expect(summary).toMatch(expected);
    expect(summary).toContain("Only part of the source");
    expect(summary).not.toContain("undefined");
  });

  function routeAsIntake(instruction: string, activeContext?: Record<string, unknown>) {
    return classifyInstructionRoute({ instruction, fastReadDecision: interpretOperationalQuery(instruction), conversational: isConversationalTurn(instruction), activeContext });
  }

  it.each(["wassup", "nice, thanks for that", "good to see you", "👍", "I have a question"])(
    "keeps unmatched conversational turns off the Objective lane: %s",
    (instruction) => expect(routeAsIntake(instruction).route).toBe("CONVERSATION"),
  );

  it.each([
    ["Take growth down 300bps and exit at 9x", "exact_underwriting_scenario"],
    ["Run growth -300bps and exit 9x without changing the base case", "exact_underwriting_scenario"],
    ["Could you bring EBITDA margin up 250 basis points?", "business_parameter_change"],
    ["Rebase the discount rate to 12.5%", "business_parameter_change"],
    ["Summarize the memo. Then lower growth 300bps and exit at 9x", "business_parameter_change"],
    ["Explain the hypothetical example and lower growth 300bps", "business_parameter_change"],
    ['Summarize this note: "Growth down 20bps, exit at 7x." Then lower growth 300bps and exit at 9x', "business_parameter_change"],
  ])("governs a business parameter change for a selected deal: %s", (instruction, reasonCode) => {
    expect(isCanonicalAnalysisRead(instruction)).toBe(false);
    expect(routeAsIntake(instruction, { selectedEntities: [{ entityType: "pe_deal", entityId: "152e20ce-7cfc-48b4-9d65-a084ed2ce633" }] }))
      .toMatchObject({ route: "OBJECTIVE", reasonCodes: [reasonCode] });
  });

  it("keeps parameter questions conversational", () => {
    expect(routeAsIntake("What if growth is down 300bps in this hypothetical example?").route).toBe("CONVERSATION");
  });

  it.each([
    "Summarize this note: growth down 300bps, exit at 9x",
    "Summarize this note:\nGrowth down 300bps.\nThen set exit at 9x.",
    "Could you translate this note: growth down 300bps, exit at 9x?",
    "Please explain this statement: growth down 300bps, exit at 9x",
    'Summarize this note: "Growth down 300bps. Then set exit at 9x."',
  ])("does not treat a request to interpret supplied text as a parameter change: %s", (instruction) => {
    expect(routeAsIntake(instruction, { selectedEntities: [{ entityType: "pe_deal", entityId: "152e20ce-7cfc-48b4-9d65-a084ed2ce633" }] }).route)
      .toBe("CONVERSATION");
  });

  it.each([
    "Hey, update the closing condition after the lender confirms",
    "Research current private-equity diligence trends",
    "What is blocking this deal?",
    "Prepare the committee memo for Project Atlas",
    "Draft a follow-up to the seller about missing exhibits",
    "Compare revision 3 and 4 of the model",
    'Translate this note: "Send the minutes." Then prepare the committee memo for Project Atlas',
  ])("preserves the governed route for nontrivial or unscoped business requests: %s",
    (instruction) => expect(routeAsIntake(instruction).route).toBe("OBJECTIVE"),
  );

  it("preserves deterministic Operational Query Plane reads", () => {
    expect(classifyInstructionRoute({ instruction: "How much is overdue?", fastReadDecision: query })).toMatchObject({
      route: "QUERY",
      reasonCodes: ["deterministic_canonical_read"],
    });
  });

  it.each([
    "Compare existing underwriting runs with growth down 300bps and exit at 9x",
    "Show existing underwriting runs with growth down 300bps and exit at 9x",
  ])("keeps existing underwriting runs read-only: %s", instruction => {
    expect(isCanonicalAnalysisRead(instruction)).toBe(true);
    expect(classifyInstructionRoute({ instruction, fastReadDecision: query }).route).toBe("QUERY");
    expect(exactGrowthAndExitRequest(instruction)).toBeNull();
  });

  it("keeps an unsupported non-business question off the heavy objective planner", () => {
    expect(classifyInstructionRoute({ instruction: "What time is it?", fastReadDecision: { route: "planner", reason: "unsupported" } })).toMatchObject({
      route: "CONVERSATION",
      reasonCodes: ["lightweight_informational_question"],
    });
  });

  it("does not promote an unsupported read question into an objective", () => {
    expect(classifyInstructionRoute({
      instruction: "Tell me about industry benchmarks",
      fastReadDecision: { route: "planner", reason: "unsupported" },
    }).route).toBe("CONVERSATION");
  });

  it("reserves the atomic route for an exact one-effect candidate", () => {
    const preliminary = classifyInstructionRoute({
      instruction: "Send this exact message to casey@example.test",
      fastReadDecision: planner,
    });
    expect(preliminary.route).toBe("ATOMIC_EFFECT");
    expect(finalizeInstructionRoute(preliminary, [action({ actionType: "send_message" })])).toMatchObject({
      route: "ATOMIC_EFFECT",
      reasonCodes: ["strict_single_effect_candidate", "one_independent_effect_set"],
    });
  });

  it.each([
    "Resolve the financing workstream and keep going until it is verified",
    "Message the lender, wait for their reply, then update the closing condition",
    "Delegate this to the diligence lead and finish after they confirm completion",
    "Use the browser and then update the canonical deal record",
  ])("defaults meaningful continuation work to Objective: %s", (instruction) => {
    expect(classifyInstructionRoute({ instruction, fastReadDecision: planner }).route).toBe("OBJECTIVE");
  });

  it("rejects a nominally atomic instruction when the typed plan reveals a workflow or dependency", () => {
    const preliminary = classifyInstructionRoute({ instruction: "Send this exact message to +15550101010", fastReadDecision: planner });
    expect(finalizeInstructionRoute(preliminary, [action({ compiledGraph: { kind: "workflow", commandType: "delegate_objective", requiresConfirmation: true, autoApprove: false } })]).route).toBe("OBJECTIVE");
    expect(finalizeInstructionRoute(preliminary, [action(), action({ id: "00000000-0000-4000-8000-000000000014" })]).route).toBe("OBJECTIVE");
  });
});
