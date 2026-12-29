import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { fixed } from "../../packages/orchestration/src/mandate-intake";
import { challengeStrategies } from "../../packages/orchestration/src/mandate-strategy";
import { readOperations } from "../../packages/orchestration/src/strategy-operations";
import { productionProposal } from "../../packages/orchestration/src/strategy-production";
import { serviceNotes } from "../../packages/orchestration/src/strategy-service-notes";
import type { AcceptedMandate } from "../../packages/shared-types/src/mandate-v1";
import { Proposal } from "../../packages/shared-types/src/mission-ports";

const at = (hour: number) => new Date(Date.UTC(2032, 8, 17, hour)).toISOString();
const now = Date.parse(at(3)),
  companyId = randomUUID();
const m = {
  reportingCurrency: "CAD",
  root: { entityType: "external_organization", entityId: companyId },
  basis: {
    companyId,
    currency: "CAD",
    availableCash: "125",
    liquidityFloor: "5",
    commitments: [],
    approvalLimit: "120",
    fundingCap: "120",
    reservedDecisions: [],
  },
  period: { startAt: at(0), endAt: at(24) },
} as unknown as AcceptedMandate;

function recording() {
  const master = (code: string, revenue: string, cost: string, slot: number) =>
    "Order " +
    code +
    " earns CAD " +
    revenue +
    " upon delivery. All costs excluding permit fees are CAD " +
    cost +
    ", payable on reservation. Registered permit: Jasper. Engineer slot: " +
    slot +
    ".";
  return [
    "Daily access terms. Each registered permit costs CAD 73.25 once on first use per day. " +
      "Each permit covers up to two masters. Unused permits cost nothing. Permit fees are payable by " +
      at(7) +
      ".",
    "Orders end at " +
      at(6) +
      ". 3 engineer slots are available between " +
      at(9) +
      " and " +
      at(15) +
      ", with 1 master per slot.",
    master("clip-a", "82", "24", 1),
    master("clip-b", "75", "17.5", 2),
    master("clip-c", "64", "8", 3),
    "Permits are held by the reporting company and expire at " +
      at(21) +
      ". Confirmed orders are all-or-nothing. " +
      "Use is limited to reserved engineer slots. No other fees apply. Client payments settle at " +
      at(19) +
      ".",
  ].map((content) => ({ versionId: randomUUID(), content }));
}
const rows = recording();
const replace = (before: string, after: string) =>
  rows.map((r) => ({ ...r, content: r.content.replace(before, after) }));
function book(notes = rows, cash = "120") {
  const sources = serviceNotes(m, notes, now);
  const data = sources && readOperations(m, sources, now);
  return data && Proposal.parse(productionProposal(data, m, now, fixed(cash)));
}

it("prices optional studio orders against both staffed slots and the licensed daily quantity", () => {
  const selected = book()!;
  expect(selected).toMatchObject({
    cashRequired: "114.75",
    projectedNet: "42.25",
    production: {
      expires: at(6),
      versions: rows.map((r) => r.versionId),
      preferred: {
        orders: ["clip-a", "clip-b"],
        terms: ["Jasper"],
        costs: "114.75",
        proceeds: "157",
        collectBy: at(19),
      },
      alternative: { orders: ["clip-a", "clip-c"], net: "40.75" },
    },
  });
  expect(book(rows.slice().reverse())?.projectedNet).toBe("42.25");
  expect(book(rows, "114.749")?.production?.preferred.orders).toEqual(["clip-a", "clip-c"]);
  expect(book(rows, "98.749")?.projectedNet).toBe("0");
  expect(book(replace("two masters", "one master"))?.projectedNet).toBe("0");
  expect(book(replace("slot: 2", "slot: 1"))?.production?.preferred.orders).toEqual(["clip-a", "clip-c"]);
  const split = rows.map((r, i) => (i === 3 ? { ...r, content: r.content.replace("Jasper", "Oak") } : r));
  expect(book(split)?.production?.preferred.orders).toEqual(["clip-a", "clip-c"]);
  // Even distinct permits cannot give two customers the same engineer.
  const overlap = split.map((r) => ({ ...r, content: r.content.replace("73.25", "1").replace("slot: 2", "slot: 1") }));
  expect(book(overlap)?.production?.preferred.orders).toEqual(["clip-a", "clip-c"]);
  const stop = challengeStrategies(
    m,
    [selected],
    "100",
    [],
    { version: 1, epoch: 2, inputId: randomUUID(), instruction: "Pause capacity", frozen: ["capacity"] },
    new Date(now),
  );
  expect(stop.selected).toEqual([]);
});

it("withdraws the whole schedule on inconsistent authority, costs, dates or staffing", () => {
  for (const [prior, changed] of [
    ["reporting company", "parent company"],
    ["Jasper", "Jasper pending consent"],
    ["Jasper", "Jasper, if approved"],
    ["CAD 24", "USD 24"],
    ["CAD 24", "CAD 24 plus tax"],
    ["No other fees apply.", ""],
    ["Unused permits cost nothing.", ""],
    ["Use is limited to reserved engineer slots.", ""],
    ["first use", "every use"],
    ["permit fees", "badge fees"],
    ["Engineer slot: 1", "Operator slot: 1"],
    ["slot: 3", "slot: 4"],
    ["clip-c", "clip-a"],
    [at(21), at(15)],
    [at(19), at(14)],
    [at(19), at(15)],
    [at(19), at(24)],
    [at(7), at(4)],
    [at(9), at(16)],
    [at(6), "2032-09-31T06:00:00Z"],
    ["1 master per slot", "1 record per slot"],
  ] as const)
    expect(serviceNotes(m, replace(prior, changed), now), prior).toBeUndefined();
  expect(serviceNotes(m, rows, Date.parse(at(6)))).toBeUndefined();
  expect(
    serviceNotes({ ...m, root: { entityType: "external_organization", entityId: randomUUID() } }, rows, now),
  ).toBeUndefined();
  expect(serviceNotes(m, [...rows, rows[2]!], now)).toBeUndefined();
  expect(serviceNotes(m, [...rows, { versionId: randomUUID(), content: "x".repeat(8193) }], now)).toBeUndefined();
});
