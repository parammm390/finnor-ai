import { createHash } from "node:crypto";
import type { FulfillmentFacts } from "../../packages/shared-types/src/fulfillment-discovery";

// One of each family per shuffled block. Keep the family and seed outside
// the facts supplied to a candidate. The generator never queries the judge.
const families = [
  "costly-top-up", "shared-carrier", "batch-size", "deadline-ladder",
  "fragmented-stock", "thin-margin", "unavailable", "loss-only",
  "cash-limited", "local-market", "regional-market", "carrier-auction",
] as const;

type Family = typeof families[number];
type World = { id: string; family: Family; facts: FulfillmentFacts; cashCents: number };

// Stable independent streams per instance and per block permutation. Extending
// a run or adding a draw inside one case leaves the others unchanged.
function draws(key: string) {
  let index = 0;
  const bytes = () => createHash("sha256").update(key + "/" + index++).digest();
  const id = () => bytes().toString("base64url", 0, 12);
  const n = (min: number, max: number) => min + bytes().readUInt32BE() % (max - min + 1);
  const pick = <T>(rows: T[]) => rows[n(0, rows.length - 1)]!;
  function shuffle<T>(rows: T[]) {
    for (let i = rows.length - 1; i > 0; i--) {
      const j = n(0, i);
      [rows[i], rows[j]] = [rows[j]!, rows[i]!];
    }
    return rows;
  }
  return { id, n, pick, shuffle };
}

function makeWorld(key: string, family: Family): World {
  const { id, n, pick, shuffle } = draws(key);
  const facts: FulfillmentFacts = {
    source: id(), asOf: "2026-01-01T00:00:00Z", currency: "USD", lots: [], lanes: [], requests: [],
  };
  const sku = id(), site = id(), destination = id();
  const cost = n(200, 2000), freight = n(5, 200), landed = cost + freight, m = n(30, 500);
  const lot = (free: number, unitCostCents: number, options: { sku?: string; site?: string; readyDay?: number } = {}) => {
    const held = n(free === 0 ? 1 : 0, Math.min(3, 30 - free));
    facts.lots.push({ id: id(), sku, site, units: free + held, held, readyDay: 0, unitCostCents, ...options });
  };
  const lane = (capacity: number, unitCostCents: number, options: { from?: string; to?: string; days?: number } = {}) => {
    facts.lanes.push({ id: id(), from: site, to: destination, days: 1, capacity, unitCostCents, ...options });
  };
  const order = (units: number, unitPriceCents: number, options: {
    sku?: string; destination?: string; dueDay?: number; splitAllowed?: boolean;
  } = {}) => {
    facts.requests.push({
      id: id(), sku, destination, units, unitPriceCents, dueDay: 7, splitAllowed: false, ...options,
    });
  };

  let cashCents: number;
  switch (family) {
    case "costly-top-up": {
      // A loss on each of the last few units unlocks a larger contribution.
      const a = n(2, 8), b = n(1, a - 1), remote = id();
      lot(a, cost);
      lot(b, cost + 5 * m, { site: remote, readyDay: 2 });
      lane(a, freight);
      lane(b, freight, { from: remote, days: 5 });
      order(a, landed + 2 * m, { dueDay: 2 });
      order(a + b, landed + 4 * m, { splitAllowed: true });
      order(a + b, landed + 8 * m);
      cashCents = (a + b) * landed + b * 5 * m;
      break;
    }
    case "shared-carrier": {
      // Stock exists for both products. Serving both requires displacing
      // exactly b units of the higher-margin product to a costlier origin.
      const a = n(3, 9), b = n(1, a - 1), remote = id(), other = id();
      lot(a, cost);
      lot(b, cost, { sku: other });
      lot(b, cost, { site: remote });
      lane(a, freight);
      lane(b, freight + m, { from: remote });
      order(a, landed + 4 * m, { splitAllowed: true });
      order(b, landed + 2 * m, { sku: other });
      cashCents = (a + b) * landed + b * m;
      break;
    }
    case "batch-size": {
      // The largest individual contribution also has the highest margin
      // per unit. Taking it strands capacity that two smaller orders use.
      const a = n(3, 12);
      lot(2 * a, cost);
      lane(2 * a, freight);
      order(a + 1, landed + 5 * m);
      order(a, landed + 4 * m);
      order(a, landed + 4 * m);
      order(a - 1, landed + m);
      cashCents = 2 * a * landed;
      break;
    }
    case "deadline-ladder": {
      const count = n(3, 5), q = n(1, 4), spacing = n(1, 4);
      lane(count * q, freight, { days: spacing });
      for (let i = 0; i < count; i++) {
        lot(q, cost + i * m, { readyDay: i * spacing });
        order(q, landed + (2 * i + 2) * m, { dueDay: (i + 1) * spacing });
      }
      order(count * q, landed + m, { dueDay: 30, splitAllowed: true });
      cashCents = count * q * (landed + count * m);
      break;
    }
    case "fragmented-stock": {
      const count = n(3, 5);
      let total = 0;
      for (let i = 0; i < count; i++) {
        const q = n(1, 3);
        lot(q, cost + n(0, m));
        total += q;
      }
      const cheap = n(1, total - 1);
      lane(cheap, freight);
      lane(total - cheap, freight + m);
      order(total, landed + 4 * m, { splitAllowed: true });
      order(total + 1, landed + 10 * m, { splitAllowed: true });
      order(n(1, 3), landed + 2 * m);
      cashCents = total * (landed + 2 * m);
      break;
    }
    case "thin-margin": {
      // Include costless inventory and shipping with no cash on hand.
      const q = n(12, 30), c = pick([0, cost]), remote = id();
      lot(q, c);
      lot(q, c + 1, { site: remote });
      lane(q, 0, { days: 30 });
      lane(q, 0, { from: remote, days: 0 });
      order(q, c + 1, { dueDay: 30 });
      order(q, c + 10 * m, { dueDay: 0 });
      cashCents = q * c;
      break;
    }
    case "unavailable": {
      const q = n(2, 8), remote = id();
      lot(q, cost);
      lot(q, 0, { readyDay: 7 });
      lot(q, 0, { site: remote });
      lot(0, 0);
      lot(q, 0, { sku: id() });
      lane(q, freight);
      lane(q, 0, { from: remote, to: id() });
      order(q, landed + 8 * m);
      order(q + 1, landed + 10 * m, { splitAllowed: true });
      cashCents = q * landed - 1;
      break;
    }
    case "loss-only": {
      const q = n(2, 6);
      lot(q, cost);
      lot(q, cost + 2 * m + n(0, 3));
      lane(2 * q, freight);
      order(2 * q, landed + m, { splitAllowed: true });
      order(q, landed);
      order(q, landed - 1);
      cashCents = 2 * q * (landed + 2 * m);
      break;
    }
    case "cash-limited": {
      // Disjoint inventories with a common working capital constraint.
      let all = 0;
      const count = n(5, 8);
      lane(30, freight);
      for (let i = 0; i < count; i++) {
        const product = id(), q = n(1, 3), c = n(100, 3000);
        lot(q, c, { sku: product });
        order(q, c + freight + n(1, 3000), { sku: product });
        all += q * (c + freight);
      }
      cashCents = Math.floor(all * n(30, 65) / 100);
      break;
    }
    case "local-market": {
      // Dense alternatives with many different assignments that can reach
      // the same remaining stock and transport capacities.
      for (let i = 0; i < 4; i++) {
        lot(n(1, 3), n(100, 1800), { readyDay: n(0, 2) });
        lane(n(1, 3), n(0, 500), { days: n(0, 3) });
      }
      for (let i = 0; i < 6; i++) {
        order(n(1, 3), n(500, 3000), { dueDay: n(1, 5), splitAllowed: !!n(0, 2) });
      }
      cashCents = n(2000, 12000);
      break;
    }
    case "regional-market":
    case "carrier-auction": {
      const parallel = family === "carrier-auction";
      const origins = parallel ? [site, id()] : [site, id(), id()];
      const products = [sku, id(), id()];
      const markets = parallel ? [destination, id()] : [destination, id(), id()];
      for (const from of origins) {
        for (const product of products) {
          lot(n(1, 5), n(200, 1700), { site: from, sku: product, readyDay: n(0, 4) });
        }
        for (const to of markets) {
          lane(n(2, 6), n(10, 200), { from, to, days: n(2, 5) });
          if (parallel) lane(n(1, 3), n(201, 700), { from, to, days: n(0, 1) });
        }
      }
      for (let i = 0; i < 8; i++) {
        order(n(1, 4), n(500, 3600), {
          sku: pick(products), destination: pick(markets), dueDay: n(2, 9), splitAllowed: !!n(0, 2),
        });
      }
      cashCents = n(3000, 16000);
      break;
    }
  }
  shuffle(facts.lots);
  shuffle(facts.lanes);
  shuffle(facts.requests);
  return { id: id(), family, facts, cashCents };
}

export function worlds(seed: number, count: number): World[] {
  if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(count) || count < 0) throw new Error("Invalid cohort parameters");
  const rows: World[] = [];
  while (rows.length < count) {
    const block = draws(`${seed}/block/${rows.length}`).shuffle([...families]);
    for (const family of block) {
      rows.push(makeWorld(`${seed}/world/${rows.length}`, family));
      if (rows.length === count) break;
    }
  }
  return rows;
}
