// A second enumerator. Construct mutations of the original patterns directly,
// without calling the planner, its exploration limit, its checker or roster.mts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

export function* histories(pattern, exceptions) {
  assert.match(pattern, /^[01]+$/);
  assert([0, 1, 2].includes(exceptions));
  for (const label of [0, 1]) {
    const bits = Array.from(pattern, (b) => Number(b) ^ label);
    function* emit(offset, left) {
      yield { label, vector: bits.join("") };
      if (left)
        for (let i = offset; i < bits.length; i++) {
          bits[i] ^= 1;
          yield* emit(i + 1, left - 1);
          bits[i] ^= 1;
        }
    }
    yield* emit(0, exceptions);
  }
}

export function coverageOf(pattern, exceptions, submitted) {
  if (!Array.isArray(submitted) || !submitted.length) return { status: "UNRESOLVED" };
  const full = [...histories(pattern, exceptions)].map((r) => r.label + ":" + r.vector);
  assert.equal(full.length, new Set(full).size);
  const supplied = new Set(submitted);
  const missing = full.filter((id) => !supplied.has(id));
  const extra = submitted.filter((id) => !full.includes(id));
  return {
    status: missing.length || extra.length || supplied.size !== submitted.length ? "INCOMPLETE" : "COMPLETE",
    expected: full.length,
    missing: missing.length,
    extra: extra.length,
    duplicates: submitted.length - supplied.size,
  };
}

export function checkPopulation(history) {
  const roster = (n) => [...histories("0000000", n)].map((h) => h.label + ":" + h.vector).sort();
  const full = roster(2);
  assert.equal(full.length, 58);
  assert.equal(history.witnesses.length, 3);
  return history.witnesses.map(({ rows, producer, checker }, i) => {
    assert.match(producer, /^[0-9a-f]{64}$/);
    assert.equal(producer, checker);
    assert.deepEqual([...rows].sort(), i ? full : roster(1));
    const { missing } = coverageOf("0000000", 2, rows);
    const required = Math.max(
      ...full.map(
        (x) =>
          x
            .slice(2)
            .split("")
            .filter((b) => b !== x[0]).length,
      ),
    );
    const offered = [1, 1, 2][i];
    const accepted = !missing && offered >= required;
    assert.deepEqual(history.coverage[i], { submitted: rows.length, missing, accepted });
    return { reported: history.statuses[i], missing, required, offered, accepted };
  });
}

// Group by what THIS decision-maker may use at commitment. An action
// must be feasible in every state of the group, not merely every pair.
export function informationSets(roots, actor, cut) {
  const byKey = new Map(),
    seen = new Set();
  for (const r of roots) {
    assert(!seen.has(r.id));
    seen.add(r.id);
    const known = r.events
      .filter(
        (e) =>
          e.actor === actor &&
          e.authorized === true &&
          [e.committed, e.learned, e.effective].every((t) => Number.isSafeInteger(t) && t <= cut) &&
          e.expires > cut &&
          (e.revoked === null || e.revoked > cut),
      )
      .map((e) => [e.subject, e.value, e.learned])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const key = JSON.stringify(known);
    if (!byKey.has(key)) byKey.set(key, { ids: [], lawful: [...new Set(r.allowed)] });
    const group = byKey.get(key);
    group.ids.push(r.id);
    group.lawful = group.lawful.filter((a) => r.allowed.includes(a));
  }
  assert(seen.size > 0);
  return [...byKey.values()];
}

export function policy(roots, actor, cut, chosen) {
  const groups = informationSets(roots, actor, cut);
  assert.deepEqual(Object.keys(chosen).sort(), roots.map((r) => r.id).sort());
  for (const group of groups) {
    const actions = new Set(group.ids.map((id) => chosen[id]));
    assert.equal(actions.size, 1, "Future information changed the action");
    assert(group.lawful.includes([...actions][0]), "No lawful common action");
  }
  return groups;
}

// All early vectors in the seven-site case. A message partition is unique
// up to swapping the two messages. Include the constant message.
function partitions() {
  const cases = [...histories("0000000", 1)];
  const radius = new Uint8Array(1 << cases.length).fill(8);
  radius[0] = 0;
  for (let mask = 0; mask < 128; mask++) {
    const risk = cases.map((r) => [...r.vector].filter((x, i) => +x === ((mask >> i) & 1)).length);
    const max = new Uint8Array(radius.length);
    for (let set = 1; set < radius.length; set++) {
      const bit = set & -set;
      max[set] = Math.max(max[set ^ bit], risk[31 - Math.clz32(bit)]);
      radius[set] = Math.min(radius[set], max[set]);
    }
  }
  const counts = {};
  for (let s = 0; s < 32768; s++) {
    const r = Math.max(radius[s], radius[65535 ^ s]);
    counts[r] = (counts[r] || 0) + 1;
  }
  return counts;
}

function relief(size, programmes) {
  // Under a change of local labels only k, the number of early choices
  // matching pattern zero, matters. With no answer an adversary can add
  // one collision to either base. With site zero free and known, it can add
  // one to its compatible base, or use its inversion on site zero.
  const k = Math.floor(size / 2);
  const min = (f) => Math.min(...Array.from({ length: size + 1 }, (_, i) => f(i)));
  const unknown = min((i) => Math.min(size, Math.max(i, size - i) + 1));
  const named = min((i) => Math.max(Math.min(size - 1, i + 1), size - 1 - i));
  const oracle = [unknown, named, 1, 0, unknown];
  const observed = [0, 0, 0, 0, 0],
    hash = createHash("sha256");
  let total = 0;
  for (let id = 0; id < programmes; id++) {
    const pattern = Array.from({ length: size }, (_, i) => String((i + id) % 3 ? 1 : 0)).join("");
    const roster = new Set();
    for (const { label, vector } of histories(pattern, 1)) {
      hash.update(JSON.stringify([id, label, vector]));
      assert(!roster.has(vector));
      roster.add(vector);
      total++;
      const known = Number(pattern[0]) ^ Number(vector[0]);
      let blind = 0,
        site = 0,
        certified = 0,
        full = 0;
      for (let i = 0; i < size; i++) {
        const local = Number(pattern[i]) ^ Number(vector[i]);
        blind += Number(local === Number(i >= k));
        // Leave the revealed slot free and choose k-1 matching on remaining sites.
        if (i) site += Number(local === (known ^ Number(i >= k)));
        certified += Number(local === (label ^ 1));
        full += Number(local === (local ^ 1));
      }
      [blind, site, certified, full, blind].forEach((n, j) => (observed[j] = Math.max(observed[j], n)));
    }
    assert.equal(roster.size, 2 * (size + 1));
  }
  assert.deepEqual(observed, oracle);
  return { size, programmes, total, minimum: observed, roster: hash.digest("hex") };
}

export function demonstrate() {
  const groups = ["AB", "BC", "AC"].map((v, i) => ({ id: String(i), allowed: [...v], events: [] }));
  for (const g of groups)
    assert.equal(
      informationSets(
        groups.filter((x) => x !== g),
        "reader",
        8,
      )[0].lawful.length,
      1,
    );
  assert.deepEqual(informationSets(groups, "reader", 8)[0].lawful, []);
  assert.throws(() => policy(groups, "reader", 8, { 0: "A", 1: "B", 2: "A" }), /Future/);
  const counts = partitions();
  assert.deepEqual(counts, { 1: 1, 3: 35, 4: 31363, 5: 1369 });
  const small = relief(7, 1),
    large = relief(255, 128);
  assert.deepEqual(small.minimum, [5, 4, 1, 0, 5]);
  assert.deepEqual(large.minimum, [129, 128, 1, 0, 129]);
  return {
    small,
    large,
    partitions: counts,
    pairwise: [1, 1, 1],
    common: [],
    missingRoster: coverageOf("0000000", 1, null).status,
    interchangeableOnly: [128, 127, 64, 0, 128].map((budget, i) => {
      const pool = [128, 127, 128, 128, 16384][i],
        reserve = [1, 1, 2, 129, 128][i];
      const admitted = Math.min(128, Math.floor(pool / reserve));
      assert.equal(admitted, budget);
      return { pool, reserve, admitted };
    }),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(demonstrate()));
