import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { millLedger } from "../fixtures/mill-ledger";
import { fixed } from "../../packages/orchestration/src/mandate-intake";
import { shopNotes } from "../../packages/orchestration/src/strategy-shop-notes";
import { readOperations } from "../../packages/orchestration/src/strategy-operations";
import { productionProposal } from "../../packages/orchestration/src/strategy-production";
import type { AcceptedMandate } from "../../packages/shared-types/src/mandate-v1";

const now = Date.UTC(2030, 4, 4);
const at = (h: number) => new Date(now + 3_600_000 * h).toISOString();
const companyId = randomUUID();
const m = {
  root: { entityType: "external_organization", entityId: companyId },
  period: { startAt: at(0), endAt: at(40) },
  reportingCurrency: "USD",
  basis: {
    companyId,
    currency: "USD",
    approvalLimit: "200",
    fundingCap: "200",
    availableCash: "200",
    liquidityFloor: "0",
    reservedDecisions: [],
    commitments: [],
  },
} as unknown as AcceptedMandate;
const rows = millLedger(now).map((content) => ({ versionId: randomUUID(), content }));
function price(source = rows, cap = "200", clock = now) {
  const notes = shopNotes(m, source, clock);
  const book = notes && readOperations(m, notes, clock);
  return book && productionProposal(book, m, clock, fixed(cap));
}
const change = (a: string, b: string) => rows.map((r) => ({ ...r, content: r.content.replace(a, b) }));

// Regression property
it("prices the shared permit once across separate orders and binds all four notes", () => {
  const result = price();
  expect(result).toMatchObject({
    projectedNet: "66",
    cashRequired: "107",
    production: {
      preferred: { orders: ["Hills", "Cross"], batches: ["Alder"], proceeds: "173" },
      direct: { net: "57", orders: ["Loft"] },
    },
  });
  expect(result?.production?.versions.slice().sort()).toEqual(rows.map((r) => r.versionId).sort());
  expect(price([...rows].reverse())?.projectedNet).toBe("66");
  expect(price(change("USD 19", "USD 29"))?.projectedNet).toBe("57");
  expect(price(change("four battens and", "three battens and"))?.projectedNet).toBe("57");
  expect(price(change(at(8), at(13)))?.projectedNet).toBe("57");
  expect(price(rows, "106")?.projectedNet).toBe("57");
  expect(price(rows, "200", Date.parse(at(4)))).toBeUndefined();
});

it("declines incomplete, out-of-scope or ambiguous production and dispatch records", () => {
  for (const [a, b] of [
    ["valid permits", "pending permits"],
    ["Licensed stores", "Licensed exporters"],
    ["Licensed stores may buy both products.", ""],
    ["at no extra cost", "for a fee"],
    ["USD 92", "GBP 92"],
    ["on first use", "per shift"],
    ["USD 19", "USD 19 plus tax"],
    ["a log", "an elm log"],
    ["one sawyer shift", "one oak log and one sawyer shift"],
    ["One cedar log", "One cedar log and one cedar log"],
    ["Keep goods until", "Inventory is impounded until"],
    ["valid permits", "valid parking permits"],
    ["one sawyer shift", "one unavailable sawyer shift"],
    ["One cedar log", "One encumbered cedar log"],
    ["Store Hills", "Store cross"],
    ["at no extra cost", "only with written authorization at no extra cost"],
    ["one log at", "one finished log at"],
    ["four battens at", "four raw battens at"],
    ["at pickup", "in advance"],
    ["payable at start", "payable at " + at(6)],
    [at(-1), at(1)],
  ] as const) {
    expect(change(a, b), a).not.toEqual(rows);
    expect(price(change(a, b)), a).toBeUndefined();
  }
  for (const drop of rows) expect(price(rows.filter((r) => r !== drop))).toBeUndefined();
  expect(price([...rows, { versionId: randomUUID(), content: "Also pay USD 80 at settlement." }])).toBeUndefined();
  expect(shopNotes({ ...m, root: { ...m.root!, entityId: randomUUID() } }, rows, now)).toBeUndefined();
});
