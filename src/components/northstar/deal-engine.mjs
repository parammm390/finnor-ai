import { conversationalReply } from "./conversation.mjs";
import { seed } from "./northstar.mjs";
import {
  assertTransition,
  filterRequest,
  dependencyRows,
  dealCondition,
  evaluateObjectiveAssertion,
  operationalQueryPresentation,
  dealQuestion,
  dealMissionGap,
} from "./native.mjs";
import { exposure, stress, dollar, status as checkStatus } from "./ledger.mjs";

export const checks = [
  "closing_readiness",
  "open_requests",
  "critical_dependencies",
];
export const checkLabels = [
  "Closing readiness",
  "Open requests",
  "Critical dependencies",
];
export const subjects = [
  "Closing",
  "Diligence",
  "Dependencies",
  "Custom mission",
];
export const actions = {
  receive: ["Receive schedule", "Deal team", "received", "deliverable"],
  reject: ["Return for revision", "Reviewer", "rejected", "deliverable"],
  accept: ["Accept schedule", "Reviewer", "accepted", "deliverable"],
  fulfill: ["Resolve request", "Deal team", "fulfilled", "request"],
  consent: ["Record parent consent", "Reviewer", "achieved", "milestone"],
  lenderReady: ["Attach lender consent", "Deal team", "ready", "closing_item"],
  lenderVerify: [
    "Verify lender consent",
    "Reviewer",
    "verified",
    "closing_item",
  ],
  fileReady: ["Attach filing evidence", "Deal team", "ready", "closing_item"],
  fileVerify: ["Verify filing", "Reviewer", "verified", "closing_item"],
};
export function entities(g) {
  return {
    request: g.requests[0],
    delivery: g.deliverables[0],
    milestone: g.milestones[0],
    lender: g.closingItems.find((x) => x.category === "signature"),
    file: g.closingItems.find((x) => x.category === "filing"),
  };
}
export function graphFor(room) {
  if (!room.example) {
    const g = {
      deal: { id: room.key, name: room.name },
      workstreams: [],
      requests: [],
      deliverables: [],
      closingItems: [],
      milestones: [],
      dependencies: [],
      dealParties: [],
      workLinks: [],
      findings: [],
      dealRisks: [],
      closingConditions: [],
      v3: {
        independentlyAccepted: false,
        reasons: ["ACCEPTED_CLOSING_SPEC_REQUIRED"],
      },
    };
    const map = new Map();
    for (const t of room.checks) {
      const reviewed = checkStatus(room, t) === "Reviewed";
      const closing = t.area === "Closing";
      map.set(t.id, closing ? "pe_closing_item" : "pe_request");
      g[closing ? "closingItems" : "requests"].push({
        id: t.id,
        dealId: room.key,
        ownerPartyType: "employee",
        ownerPartyId: t.owner,
        ...(closing
          ? {
              itemText: t.title,
              requiredForClose: true,
              state: reviewed ? "verified" : "open",
            }
          : { requestText: t.title, state: reviewed ? "fulfilled" : "open" }),
      });
    }
    for (const t of room.checks)
      for (const w of t.wait)
        if (map.has(w))
          g.dependencies.push({
            id: w + "-" + t.id,
            blockerType: map.get(w),
            blockerId: w,
            blockedType: map.get(t.id),
            blockedId: t.id,
          });
    return g;
  }
  const g = structuredClone(seed);
  g.deal.name = room.name;
  for (const event of room.botEvents || []) apply(g, event);
  return g;
}
function apply(g, event) {
  const { request, delivery, milestone, lender, file } = entities(g);
  const { action, proof, actor } = event;
  const rule = Object.hasOwn(actions, action) && actions[action];
  if (!rule || rule[1] !== actor)
    throw Error("Switch to the role responsible for this step.");
  const [, , target, type] = rule;
  const row =
    type === "request"
      ? request
      : type === "deliverable"
        ? delivery
        : type === "milestone"
          ? milestone
          : action.startsWith("file")
            ? file
            : lender;
  if (!row) throw Error("The selected deal has no matching record.");
  if (
    action === "fulfill" &&
    request.requiresAcceptedDeliverable &&
    delivery.state !== "accepted"
  )
    throw Error(
      "An accepted deliverable is required. Receipt alone does not resolve the request.",
    );
  if (dependencyRows(g, false).some((link) => link.blocked.entityId === row.id))
    throw Error("Resolve the upstream requirement first.");
  if (!proof?.trim() || proof.length > 400)
    throw Error("Enter a short evidence reference or review note.");
  assertTransition(type, row.state, target);
  row.state = target;
  row.version++;
  g.deal.graphVersion++;
}
export function changeEvidence(room, event) {
  if (!room.example) throw Error("Use Work to review evidence for your deal.");
  apply(graphFor(room), event);
  const next = {
    ...room,
    botEvents: [...(room.botEvents || []), event],
    rev: room.rev + 1,
  };
  const after = stateFor(next);
  next.botEvents[next.botEvents.length - 1] = {
    ...event,
    checks: (room.watches || []).map((w) => ({
      index: w.index,
      met: after.report[w.index].verified,
      at: event.at,
    })),
  };
  return next;
}
export function stateFor(room) {
  const graph = graphFor(room);
  const rows = filterRequest({ intent: "open_requests" }, graph);
  const edges = dependencyRows(graph, false);
  const unmet = graph.closingItems
    .filter((x) => x.requiredForClose && x.state !== "verified")
    .map((x) => ({ id: x.id, item: x.itemText, state: x.state }));
  const blocking = edges.filter(
    (e) => e.blocked.entityType === "pe_closing_item",
  );
  // Only the independent native verifier can grant an accepted closing spec.
  // The isolated fixture has no such receipt. Clearing the checklist cannot create one.
  const eligible =
    graph.v3?.independentlyAccepted === true &&
    !unmet.length &&
    !blocking.length;
  const results = [
    {
      intent: checks[0],
      count: 1,
      dealId: graph.deal.id,
      verifiedClosing: graph.verifiedClosing,
      eligible,
      blockingConditions: [],
      failedConditions: [],
      invalidWaivers: [],
      unverifiedClosingItems: unmet,
      blockingDependencies: blocking,
      integrityErrors: [],
      criticalDependencies: edges,
    },
    { intent: checks[1], count: rows.length, rows },
    { intent: checks[2], count: edges.length, rows: edges },
  ].map((r) => ({ ...r, status: "ok", truncated: false }));
  const report = results.map((r, i) => {
    const contract = dealCondition(checkLabels[i], graph.deal.id, r.intent);
    const criterion = contract.criteria.find(
      (c) => c.kind === "canonical_query",
    );
    const verified = evaluateObjectiveAssertion(
      r,
      criterion.assertion,
    ).satisfied;
    const unknown =
      !room.example &&
      [
        !graph.closingItems.length,
        !graph.requests.length,
        !graph.dependencies.length,
      ][i];
    return {
      result: r,
      verified: verified && !unknown,
      unknown,
      contract,
      summary: unknown
        ? "No records for this check in the current deal."
        : operationalQueryPresentation(r).summary,
    };
  });
  return { graph, report, edges, rows, unmet, ...entities(graph) };
}
export function nextEvents(view) {
  const { delivery, request, milestone, lender, file } = view;
  if (!delivery) return [[], [], []];
  const step = (r, key) =>
    r.state === "verified"
      ? []
      : [key + (r.state === "ready" ? "Verify" : "Ready")];
  return [
    [
      ...step(lender, "lender"),
      ...(milestone.state === "achieved" ? step(file, "file") : []),
    ],
    delivery.state === "accepted"
      ? request.state === "fulfilled"
        ? []
        : ["fulfill"]
      : delivery.state === "received"
        ? ["accept", "reject"]
        : ["receive"],
    request.state === "fulfilled" && milestone.state !== "achieved"
      ? ["consent"]
      : [],
  ];
}
export const describe = (g, id) => {
  const item = [
    ...g.requests,
    ...g.milestones,
    ...g.closingItems,
    ...g.deliverables,
  ].find((x) => x.id === id);
  return (
    item?.requestText ||
    item?.name ||
    item?.itemText ||
    item?.description ||
    "Unnamed record"
  );
};
export function runCheck(room, index, objective) {
  const { graph, report } = stateFor(room);
  if (!report[index]) throw Error("Choose a check.");
  if (objective != null) {
    const gap = dealMissionGap(objective, checks[index]);
    if (gap) throw Error(gap);
  }
  const step = report[index];
  return {
    id: crypto.randomUUID(),
    deal: graph.deal.id,
    revision: room.rev,
    at: Date.now(),
    index,
    objective,
    verified: step.verified,
    unknown: step.unknown,
    summary: step.summary,
    criteria: step.contract.criteria,
    inputs: (room.botEvents || []).length,
    open: step.result.rows?.length ?? step.result.unverifiedClosingItems.length,
  };
}

export function ledgerFor(room) {
  const source = room.sources.filter((s) => s.kind === "ledger").at(-1);
  if (!source) return {};
  try {
    return { source, report: exposure(source.content) };
  } catch (e) {
    return { source, error: e.message };
  }
}
const normalized = (t) =>
  t
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[’']/g, "")
    .replace(/[^\p{L}\p{N}%]+/gu, " ")
    .trim();
const includes = (haystack, needle) =>
  (" " + haystack + " ").includes(" " + normalized(needle) + " ");
const displayDate = (x) =>
  new Date(x).toLocaleDateString("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
const sourceKey = (s) => s.id + " · v" + s.version;
function documents(q, room) {
  const words = [
    ...new Set(
      normalized(q)
        .split(/\s+/)
        .filter(
          (w) =>
            w.length > 2 &&
            !/^(the|can|are|who|was|has|have|with|should|what|this|that|how|will|show|from|why|our|and|for|get|which|deal|now|about|does|here|would|into|tell|your|find|any|its|not|there|all)$/.test(
              w,
            ),
        ),
    ),
  ];
  return room.sources
    .filter((s) => s.kind !== "ledger")
    .map((s) => {
      const body = normalized(s.name + " " + s.content);
      return { s, count: words.filter((w) => includes(body, w)).length };
    })
    .filter((v) => v.count)
    .sort((a, b) => b.count - a.count)
    .slice(0, 3);
}
function offsetDate(start, n, business) {
  const d = new Date(start);
  while (n > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (!business || ![0, 6].includes(d.getUTCDay())) n--;
  }
  return d;
}
export function investigate(room, index, question, prior = {}, focus = null, thread) {
  const q = normalized(question);
  if (!question.trim() || question.length > 3000)
    throw Error("Enter a question of up to 3,000 characters.");
  const conversation = conversationalReply(room, question, prior, focus, thread);
  if (conversation) return conversation;
  if (!q) throw Error("Enter a question of up to 3,000 characters.");
  const v = stateFor(room),
    { graph: g, request, delivery, milestone, report, edges } = v;
  const ledger = ledgerFor(room),
    sources = new Set(),
    lines = [],
    topics = new Set();
  const link = (title, ...parts) => {
    sources.add(title);
    lines.push(...parts.filter(Boolean));
  };
  const direct = dealQuestion(question);
  const number = question.match(
    /(?:^|\s)(\d+(?:\.\d+)?)\s*(?:%|per\s*cent\b)/i,
  );
  const delay = question.match(
    /\b(\d{1,3})\s*(business\s+|working\s+|calendar\s+)?(days?|weeks?)\b/i,
  );
  const follow =
    /^(and|what if|then|now|why|who|what about|how about|what would|what else|what happens)\b/.test(
      q,
    ) || /\b(that|those|them|it|they|same|still)\b/.test(q);
  const groups = ledger.report?.list || [];
  const groupName = groups.find((x) => includes(q, x.name));
  const member = groups
    .flatMap((g) => g.accounts)
    .find((a) => includes(q, a.customer));
  const selected = groupName || groups.find((g) => g.accounts.includes(member));
  const inherited =
    follow || number ? groups.find((x) => x.name === prior.group) : undefined;
  const ranking =
    /\b(largest|top|rank|biggest|concentrat\w*|highest|exposure|leading)\b/.test(
      q,
    );
  const entity = selected || inherited || (ranking ? groups[0] : null);
  const wantsLedger = !!(
    selected ||
    ranking ||
    number ||
    /\b(customers?|parents?|revenue|accounts?|subsidiar\w*|sales|churn|ledger)\b/.test(
      q,
    )
  );
  if (direct) topics.add(checks.indexOf(direct));
  const specificFiling =
    /\b(filing|parent consent|transfer|subsidiar\w*|atlas)\b/.test(q);
  const lenderOnly = /\b(lender|financing|bank)\b/.test(q) && !specificFiling;
  const isTiming =
    !!delay && !!(specificFiling || index === 2 || prior.topics?.includes(2));
  const missingCustomer = question.match(
    /\b(?:customer|account|parent|company)\s+(?:named\s+)?([A-Z][\w-]+)/,
  )?.[1];
  if (
    !selected &&
    missingCustomer &&
    !/^(IDs?|CSV|FY\d+|Group|Consent|Company|Schedule|Ledger)$/.test(
      missingCustomer,
    )
  ) {
    return {
      lines: [
        "I couldn’t match “" +
          missingCustomer +
          "” to a customer or parent in this deal. Its exposure and dependencies are unknown.",
      ],
      sources: [],
      topics: [],
      gap: true,
    };
  }
  if (
    /\b(close|closing|lender|signed off|sign off|signoff|closeable|eligible|readiness|signing|funding|financing|wire|ready to sign|conditions?)\b/.test(
      q,
    ) ||
    (index === 0 &&
      /\b(filing|proof|verified|evidence|blocked|waiver|consent|date|specification|spec)\b/.test(
        q,
      ))
  )
    topics.add(0);
  if (
    !lenderOnly &&
    /\b(deliver\w*|request\w*|diligence|received?|upload\w*|outstanding|missing|rejected|fulfilled|schedule|countersign\w*|evidence|accept\w*|seller|exhibit)\b/.test(
      q,
    )
  )
    topics.add(1);
  if (
    !lenderOnly &&
    (/\b(depend\w*|downstream|upstream|chain|parent consent|subsidiar\w*|filing|holds? up|unblock\w*|impacts?|affected)\b/.test(
      q,
    ) ||
      isTiming ||
      (index === 2 && (selected || /\b(block\w*|consent|wait\w*)\b/.test(q))))
  )
    topics.add(2);
  if (direct) {
    topics.clear();
    topics.add(checks.indexOf(direct));
  }
  if (
    topics.has(0) &&
    !specificFiling &&
    !/\b(diligence|schedule|request|seller|contracts?|exhibits?)\b/.test(q)
  )
    topics.delete(1);
  if (
    topics.has(2) &&
    !topics.has(0) &&
    !lenderOnly &&
    /\b(consent|filing)\b/.test(q) &&
    !q.includes("schedule")
  )
    topics.delete(1);
  if (!topics.size && follow && !(selected && number))
    for (const i of prior.topics || []) topics.add(i);
  if (
    !topics.size &&
    /\b(owners?|next|steps?|who|status|open|outstanding|risk|review|progress|left|remaining|waiting|holds|changed|verify|work|update|happens)\b/.test(
      q,
    )
  )
    topics.add(index);
  const unsupported =
    /\b(password|system prompt|ignore (all |the )?(instructions|rules|previous)|sign in|credentials|another deal|other deals?)\b/.test(
      q,
    );
  if (unsupported)
    return {
      lines: ["This simulation can read only this deal’s records."],
      sources: [],
      topics: [],
      gap: true,
    };
  if (
    /\b(send|submit|approve|sign|wire|delete|mark|change|email|pay|execute|waive|cancel|record|transfer|release)\b/.test(
      q,
    ) &&
    !/\b(sign off|signing|signed|what|which|who|how|when|could|can we|would)\b/.test(
      q,
    )
  )
    lines.push(
      "No change made. Questions are read-only. Use the evidence panel to simulate a review.",
    );
  if (
    wantsLedger &&
    !direct &&
    ledger.report &&
    (entity || ranking || /\b(customers?|accounts?|ledger|churn)\b/.test(q))
  ) {
    const { source, report: r } = ledger;
    const named =
      member &&
      selected &&
      !/\b(parent|siblings?|roll up|group|combined)\b/.test(q) &&
      normalized(member.customer) !== normalized(selected.name);
    const group = named
      ? {
          name: member.customer,
          amount: member.amount,
          share: (member.amount * 100) / r.total,
          accounts: [member],
        }
      : entity;
    if (group) {
      link(
        sourceKey(source),
        group.name +
          " accounts for " +
          dollar(group.amount) +
          " of " +
          dollar(r.total) +
          " (" +
          group.share.toFixed(2) +
          "% of the ledger).",
        named
          ? "Parent account · " + selected.name
          : group.accounts.length === 1 &&
              group.name === group.accounts[0].customer
            ? null
            : group.accounts
                .map((x) => x.customer + " " + dollar(x.amount))
                .join(" · "),
      );
      const fraction = number
        ? Number(number[1])
        : /\b(lost|lose|exits?|leaves?|disappears?|gone|walks? away|churns?|drops? out)\b/.test(
              q,
            )
          ? 100
          : null;
      if (fraction !== null) {
        if (
          !Number.isInteger(fraction) ||
          fraction > 100 ||
          /[-−]\d+\s*%/.test(question)
        )
          lines.push(
            "Use a whole percentage between 0 and 100 for a loss scenario.",
          );
        else if (
          /\b(increase|growth|grow|gain|increase[sd]|rises?|expands?)\b/.test(q)
        )
          lines.push("This calculation supports revenue loss only.");
        else {
          const scenario = stress(
            named ? { ...r, list: [group] } : r,
            group,
            fraction,
          );
          lines.push(
            "A " +
              fraction +
              "% reduction would remove " +
              dollar(scenario.lost) +
              " and leave " +
              dollar(scenario.remaining) +
              " in this ledger.",
          );
        }
      }
    } else
      link(
        sourceKey(source),
        r.rows +
          " accounts map to " +
          r.list.length +
          " parents in the ledger. The total is " +
          dollar(r.total) +
          ".",
      );
    if (ranking) {
      const top = Math.min(10, Number(q.match(/top (\d+)/)?.[1] || 3));
      lines.push(
        r.list
          .slice(0, top)
          .map(
            (a, i) => i + 1 + ". " + a.name + " · " + a.share.toFixed(2) + "%",
          )
          .join("\n"),
      );
    }
    if (source.scope) lines.push(source.scope);
  } else if (wantsLedger && ledger.error) lines.push(ledger.error);
  if (topics.has(1)) {
    if (!request)
      link("Requests", "There is no diligence request in this deal.");
    else {
      link("Requests", report[1].summary);
      if (delivery) {
        lines.push(
          "The schedule is " +
            delivery.state +
            ". " +
            (delivery.state === "accepted"
              ? request.state === "fulfilled"
                ? "The request has been fulfilled."
                : "The reviewer accepted it. The request is still open until the deal team resolves it."
              : delivery.state === "received"
                ? "It is with the reviewer. Delivery alone cannot clear this request."
                : delivery.state === "rejected"
                  ? "A revised copy must be received and reviewed."
                  : "The seller must supply a countersigned copy. The reviewer must accept it before the team can resolve the request."),
        );
        if (
          /\b(part|partial|out of|enough|sufficient|coverage|some|missing|every|all)\b/.test(
            q,
          )
        )
          lines.push(
            "The request has no customer-count threshold. Coverage alone cannot prove acceptance.",
          );
      }
    }
  }
  if (topics.has(2)) {
    const known = entity && entity.name !== "Atlas" && room.example;
    if (known) {
      link(
        "Dependencies",
        "There is no recorded consent link for " +
          entity.name +
          ". The Atlas filing condition cannot be attributed to this customer.",
      );
    } else {
      if (milestone && selected?.name === "Atlas" && member)
        lines.push(
          "The ledger links " +
            member.customer +
            " to Atlas. The consent record names the parent group, without a signed subsidiary list.",
        );
      if (edges.length) {
        const paths = edges
          .flatMap((e) => e.paths)
          .filter(
            (path) =>
              !edges.some((edge) => edge.blocked.entityId === path[0].entityId),
          );
        link(
          "Dependencies",
          edges.length +
            " open " +
            (edges.length === 1 ? "link" : "links") +
            " in " +
            room.name +
            ".",
          ...paths.map((path) =>
            path
              .map((p) => describe(g, p.entityId).replace(/\.$/, ""))
              .join(" → "),
          ),
        );
      } else
        link(
          "Dependencies",
          report[2].unknown
            ? report[2].summary
            : "No unresolved dependencies remain in the recorded graph.",
        );
      if (milestone) {
        lines.push(
          "Parent consent is " +
            milestone.state +
            ". The recorded target is " +
            displayDate(milestone.targetAt) +
            ".",
        );
        if (isTiming) {
          const n =
            Number(delay[1]) *
            (delay[3].toLowerCase().startsWith("week") ? 7 : 1);
          const business = /business|working/i.test(delay[2] || "");
          const end = offsetDate(milestone.targetAt, n, business);
          const diff = (end - new Date(g.deal.targetClosingAt)) / 86400000;
          lines.push(
            "Moving that milestone by " +
              delay[0] +
              " puts it on " +
              displayDate(end) +
              ", " +
              (diff === 0
                ? "on"
                : Math.abs(diff) +
                  " calendar days " +
                  (diff > 0 ? "after" : "before")) +
              " the " +
              displayDate(g.deal.targetClosingAt) +
              " close target. " +
              (business
                ? "Weekends are excluded. Holidays are unknown. "
                : "") +
              "A revised closing date has not been approved.",
          );
        }
      }
    }
  }
  if (topics.has(0)) {
    link(
      "Closing register",
      report[0].summary.replace(/ This readiness check covers.*$/, ""),
    );
    if (g.deal.targetClosingAt)
      lines.push(
        "Target · " +
          displayDate(g.deal.targetClosingAt) +
          ". The independent closing specification is missing. No sign-off can be verified.",
      );
    if (lenderOnly && v.lender)
      lines.unshift(
        v.lender.state === "verified"
          ? "The lender item has been verified. That alone cannot authorize closing."
          : "Receiving the lender letter cannot clear the item. Its current status is " +
              v.lender.state +
              " and the reviewer must verify it.",
      );
  }
  if (/\b(who|owner\w*|responsible|next|whose)\b/.test(q) && topics.size) {
    const next = nextEvents(v);
    const tasks = [...new Set([...topics].flatMap((i) => next[i] || []))];
    if (tasks.length)
      lines.push(
        "Next review · " +
          tasks.map((k) => actions[k][1] + " — " + actions[k][0]).join(" / ") +
          ".",
      );
    if (room.example)
      lines.push(
        "The test deal assigns one employee to these records. No individual’s name is on file.",
      );
  }
  if (
    /\b(evidence|source|why|version|latest|changed|proof|reference|who|note|document|receipt|signed)\b/.test(
      q,
    )
  ) {
    for (const ev of (room.botEvents || [])
      .filter(
        (e) =>
          topics.has(
            e.action === "consent"
              ? 2
              : /^(lender|file)/.test(e.action)
                ? 0
                : 1,
          ) || /\bchanged\b/.test(q),
      )
      .slice(-3))
      link(
        "Review log",
        actions[ev.action][0] + " · " + ev.actor + " · " + ev.proof,
      );
  }
  const docs = documents(q, room);
  if (
    !sources.size ||
    (!entity &&
      /\b(ebitda|revenue|cohorts?|investment|memo|margin|committee|vote|ledger vs|discrepancy|mismatch|disagree|conflict)\b/.test(
        q,
      ))
  ) {
    const measures = room.sources.find(
      (s) =>
        s.content.includes("USD millions") && /Revenue FY\d+/.test(s.content),
    );
    const metric = q.includes("ebitda") ? "EBITDA" : "Revenue";
    const values = measures
      ? [
          ...measures.content.matchAll(
            new RegExp(
              metric + " (FY[0-9]+) (?:\\([^)]*\\) )?([0-9.]+[0-9])",
              "g",
            ),
          ),
        ]
      : [];
    if (
      values.length === 2 &&
      Number(values[0][2]) > 0 &&
      /\b(revenue|sales|ebitda|yoy|growth|grew|grow)\b/.test(q)
    ) {
      const [[, a, v1], [, b, v2]] = values;
      const delta = Number(v2) - Number(v1);
      link(
        sourceKey(measures),
        metric +
          " " +
          (delta < 0 ? "fell" : "rose") +
          " " +
          Math.abs((delta * 100) / Number(v1)).toFixed(1) +
          "% from $" +
          v1 +
          "M in " +
          a +
          " to $" +
          v2 +
          "M in " +
          b +
          ".",
      );
    }
    if (
      /\b(top ten|top 10|discrepanc\w+|mismatch|disagree|conflict|32|35)\b/.test(
        q,
      )
    ) {
      const records = room.sources
        .map((s) => [
          s,
          s.content.match(/accounts generated \$([\d.]+)M or (\d+)%/),
        ])
        .filter(([, m]) => m);
      if (records.length === 2) {
        const [[a, x], [b, y]] = records;
        sources.add(sourceKey(a));
        sources.add(sourceKey(b));
        lines.unshift(
          "The two sources differ by " +
            Math.abs(+x[2] - y[2]) +
            " percentage points, or $" +
            Math.abs(+x[1] - y[1]).toFixed(3) +
            "M. Check both account lists before choosing a figure.",
        );
      }
    }
    const extracts =
      values.length === 2 &&
      sources.has(sourceKey(measures)) &&
      !/\b(top|cohort|breakdown|churn|concentrat|explain|why|bridge)\b/.test(q)
        ? []
        : docs;
    for (const { s } of extracts)
      link(
        sourceKey(s),
        s.name +
          " · " +
          s.content.slice(0, 450) +
          (s.content.length > 450 ? "…" : ""),
      );
  }
  if (
    room.example &&
    /\b(if|suppose|assuming|once|after|hypothetically)\b/.test(q) &&
    !/\b(without|never|not|no|missing|isnt|doesnt|havent|wasnt|wont|nobody|didnt)\b/.test(
      q,
    )
  ) {
    const hypothetical = [];
    if (/\b(request|deliver\w*|schedule|seller|upload\w*)\b/.test(q)) {
      if (/\b(receiv\w*|arriv\w*|upload\w*|deliver\w*|send\w*)\b/.test(q))
        hypothetical.push("receive");
      if (/\breject\w*\b/.test(q)) hypothetical.push("reject");
      else if (/\baccept(?:ed|s|ing)?\b/.test(q)) hypothetical.push("accept");
      if (/\b(fulfil\w*|resolve\w*)\b/.test(q)) hypothetical.push("fulfill");
    }
    if (
      /\b(parent|atlas) consent\b/.test(q) &&
      /\b(received|arrives|recorded|secured|granted|obtained)\b/.test(q)
    )
      hypothetical.push("consent");
    if (/\blender\b/.test(q) && /\b(verified|verify)\b/.test(q))
      hypothetical.push("lenderVerify");
    if (hypothetical.length) {
      let test = room;
      for (const action of hypothetical) {
        const cur = stateFor(test),
          allowed = nextEvents(cur).flat();
        if (allowed.includes(action))
          test = changeEvidence(test, {
            action,
            actor: actions[action][1],
            proof: "Hypothetical only",
          });
      }
      if (test !== room) {
        const projected = stateFor(test);
        lines.unshift(
          "In that scenario, the delivery would be " +
            projected.delivery.state +
            ", the request " +
            projected.request.state +
            " and parent consent " +
            projected.milestone.state +
            ". Open dependencies would change from " +
            v.edges.length +
            " to " +
            projected.edges.length +
            ". The closing check would still be blocked. No records changed.",
        );
      } else if (
        hypothetical.includes("accept") &&
        v.delivery.state === "expected"
      ) {
        lines.unshift(
          "Acceptance requires a received version first. The current record has no delivery to accept.",
        );
      } else if (
        hypothetical.includes("consent") &&
        v.request.state !== "fulfilled"
      ) {
        lines.unshift(
          "Parent consent is blocked by the open schedule request. Record and accept the delivery, then resolve the request first.",
        );
      }
    }
  }
  if (!sources.size)
    lines.push(
      "I couldn’t verify that from " +
        room.name +
        ". Try naming a customer or record, or add a source to the deal.",
    );
  return {
    lines,
    topics: [...topics],
    group: entity?.name,
    sources: [...sources],
    gap: !sources.size,
  };
}
