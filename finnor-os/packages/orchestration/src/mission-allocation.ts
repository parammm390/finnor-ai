import type { EvidenceCut } from "../../shared-types/src/mission-evidence";
import type { AcceptedMandate, MissionRecords } from "../../shared-types/src/mandate-v1";
import type { StrategyProposal } from "../../shared-types/src/mission-ports";
import { sha256 } from "../../planning/src/canonical";
import { decimal, fixed } from "./mandate-intake";

type Opportunity = NonNullable<MissionRecords["opportunities"]>[number];
type Window = Pick<Opportunity, "expiresAt" | "leadTimeMs">;

const canonical = (s: string) => s.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ").replace(/ *\/ */g, "/");
const ref = (s: string) => sha256(s).slice(7);

// A valid pair of amounts can have a difference outside Amount's 48-character
// envelope. A forecast must not strand the entire durable revision on parse.
export function projectedNet(contribution: string, cost: string) {
  const expense = fixed(cost);
  const result = decimal(fixed(contribution) - expense);
  return result.length > 48 || decimal(-expense).length > 48 ? null : result;
}

// Compare opaque references, never transfer resource names to a worker.
// Exact identifiers bind conditions; normalizing can only add conflicts.
export function opportunityTerms(item: Opportunity, roster?: MissionRecords["roster"]) {
  return {
    ...posts(item, roster),
    ...(item.expiresAt && { expiresAt: item.expiresAt }),
    ...(item.leadTimeMs !== undefined && { leadTimeMs: item.leadTimeMs }),
    ...(item.resourceKeys && { resourceRefs: item.resourceKeys.map(k => ref(canonical(k))) }),
    ...(item.requires && { requiredRefs: item.requires.map(k => ref("record/" + k)) }),
  };
}

/** Exclusive boundary. Starting at this instant would consume the entire
 * remaining window before completion could be verified. */
function mandateDeadline(mandate: AcceptedMandate) {
  return Math.min(mandate.period?.endAt ? Date.parse(mandate.period.endAt) : Infinity,
    mandate.grant?.controllerDeadline ? Date.parse(mandate.grant.controllerDeadline) : Infinity);
}

function lastStart(item: Window, deadline: number) {
  const end = item.expiresAt ? Math.min(deadline, Date.parse(item.expiresAt)) : deadline;
  return end === Infinity ? null : end - (item.leadTimeMs ?? 0);
}

export function latestOpportunityStart(item: Window, mandate: AcceptedMandate): number | null {
  return lastStart(item, mandateDeadline(mandate));
}

/** Stress one lost exposure without adding new substitutes. Remove every
 * gain which can no longer be supported. Do not assume a related cost
 * disappears just because the forecast failed. */
export function largestExposureLoss(chosen: StrategyProposal[]) {
  if (!chosen.some(p => p.requiredRefs?.length))
    return chosen.reduce((max,p) => { const value = fixed(p.projectedNet!); return value > max ? value : max; }, 0n);
  const rows = chosen.map(p => ({ id: ref(p.key), required: p.requiredRefs, net: fixed(p.projectedNet!) }));
  let worst = 0n;
  for (const seed of rows) {
    const lost = new Set([seed.id]);
    // Set iteration also visits newly inserted dependents. Each key is
    // visited once even for a mutual co-funding condition.
    for (const key of lost) {
      for (const row of rows) if (row.required?.includes(key)) lost.add(row.id);
    }
    const loss = rows.reduce((sum, row) => lost.has(row.id) && row.net > 0n ? sum + row.net : sum, 0n);
    if (loss > worst) worst = loss;
  }
  return worst;
}

// The roster is one contemporaneous comparison, not a pool of fungible
// headcount. Ambiguous aliases cannot manufacture a second qualified unit.
function posts(item: Opportunity, roster: MissionRecords["roster"] = []) {
  const claims = [item.exposure, ...(item.resourceKeys ?? [])].map(canonical);
  const ids = roster.map(a => canonical(a.asset));
  let occupied = 0, unavailable = false;
  const masks = item.qualifications?.map(() => 0);
  for (const [i, asset] of roster.entries()) {
    const id = ids[i]!;
    const usable = asset.available && ids.indexOf(id) === ids.lastIndexOf(id);
    if (claims.includes(id)) {
      occupied |= 1 << i;
      if (!usable) unavailable = true;
    }
    if (!usable) continue;
    item.qualifications?.forEach((q, j) => {
      if (asset.qualifiedFor.includes(q)) masks![j] = (masks![j]! | (1 << i)) >>> 0;
    });
  }
  return { ...(masks?.length && { posts: masks }), ...(occupied && { occupied: occupied >>> 0 }),
    ...(unavailable && { unavailable: true as const }) };
}

// Follow alternating paths before displacing a quote. A failed augment
// means this set of posts cannot all be filled, even after reassignment.
function place(rows: StrategyProposal[], probe = false) {
  const occupied = rows.reduce((bits, p) => bits | (p.occupied ?? 0), 0);
  const choices = rows.flatMap(p => p.posts ?? []);
  if (choices.length > (probe ? 33 : 32)) return;
  const owner = new Int8Array(32).fill(-1);
  const positions: number[] = [];
  let seen = 0;
  let shortage: number | undefined;
  function augment(job: number): boolean {
    let available = choices[job]! & ~occupied;
    while ((available &= ~seen)) {
      const bit = available & -available, unit = 31 - Math.clz32(bit);
      seen |= bit;
      if (owner[unit] === -1 || augment(owner[unit]!)) {
        owner[unit] = job;
        positions[job] = unit;
        return true;
      }
    }
    return false;
  }
  for (let job = 0; job < choices.length; job++) {
    seen = 0;
    if (!augment(job)) {
      if (!probe || shortage !== undefined) return;
      // Every reachable unit is occupied by a post with no edge out of
      // this set. Those posts plus this one witness a Hall deficiency.
      shortage = 0;
      for (let bits = seen; bits; bits &= bits - 1) shortage++;
      positions[job] = -1;
    }
  }
  return { positions, shortage };
}

// Two reports can quote different versions of the same ledger, copy
// its contents, or depend on a common parent. Use only the visible cut.
export function evidenceFamilies(rows: StrategyProposal[], cut?: EvidenceCut) {
  const versions = new Map(cut?.origins.map(o => [o.versionId, o]));
  const families = new Map<string, Set<string>>();
  for (const row of rows) {
    const roots = new Set([canonical(row.source)]);
    const ids = new Set<string>();
    if (row.source.startsWith("evidence_source_version:")) ids.add(row.source.slice("evidence_source_version:".length));
    for (const id of ids) {
      const origin = versions.get(id);
      if (!origin) continue;
      roots.add("ledger/" + origin.sourceId);
      roots.add("copy/" + origin.contentHash);
      for (const parent of origin.derivedFrom) ids.add(parent);
    }
    families.set(row.key, roots);
  }
  return (a: StrategyProposal, b: StrategyProposal) => {
    const right = families.get(b.key)!;
    for (const id of families.get(a.key)!) if (right.has(id)) return true;
    return false;
  };
}

type Bundle = { mask: bigint; count: number; net: bigint; cash: bigint };
const empty: Bundle = { mask: 0n, count: 0, cash: 0n, net: 0n };
const keyOrder = (a: StrategyProposal, b: StrategyProposal) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
// An ordinary schedule with no gain cannot be selected. This objection
// alone says nothing about a separately costed conditional exchange.
export const nonpositiveContribution = "Nonpositive contribution after costs";
const wholeBook = (p: StrategyProposal) => Boolean(p.production || p.meter || p.key.startsWith("volume/") || p.key.startsWith("contrast/"));

function better(a: Bundle, b: Bundle) {
  if (a.net !== b.net) return a.net > b.net;
  if (a.cash !== b.cash) return a.cash < b.cash;
  if (a.count !== b.count) return a.count < b.count;
  const difference = a.mask ^ b.mask;
  return Boolean(a.mask & (difference & -difference));
}

/** Compare feasible commitments and withdrawals in the same traversal.
 * Each branch either takes a positive quote with its full prerequisite
 * closure or excludes it. Standalone nonpositive quotes cannot improve
 * a feasible set. A relaxation can ignore conflicts and costs, never
 * invent an incumbent. On exhaustion bound each unresolved withdrawal. */
export function allocateInvestigations(checked: StrategyProposal[], headroom: bigint | null, mandate: AcceptedMandate,
  now: Date, gap: string | null, cut?: EvidenceCut, nodeLimit?: number, probe = false) {
  // Keep derived values local to this cut. A correction can change any of
  // the terms, so nothing is memoized across requests or revisions.
  const deadline = mandateDeadline(mandate);
  const keys = new Map<string, number>();
  const facts = checked.map((p, position) => {
    const key = canonical(p.key);
    keys.set(key, (keys.get(key) ?? 0) + 1);
    return { p, position, key, exposure: canonical(p.exposure), last: lastStart(p, deadline),
      cash: p.cashRequired === null ? null : fixed(p.cashRequired) };
  });
  for (const { p, key, exposure, last, cash } of facts) {
    delete p.allocation; // never carry the previous cut's sensitivities into a correction
    if (last !== null && !(+now < last)) p.objections.push("Insufficient time before expiry");
    if (p.unavailable) p.objections.push("A fixed resource is unavailable or ambiguous");
    if (p.key.startsWith("record/") && !canonical(p.key.slice(7))) p.objections.push("Missing opportunity identity");
    if (!exposure) p.objections.push("Missing exposure identity");
    if ((p.resourceRefs && new Set(p.resourceRefs).size !== p.resourceRefs.length) ||
        (p.requiredRefs && new Set(p.requiredRefs).size !== p.requiredRefs.length))
      p.objections.push("Repeated resource or required input");
    if (keys.get(key)! > 1)
      p.objections.push("Ambiguous opportunity");
    if (cash !== null && cash < 0n) p.objections.push("Invalid cash requirement");
    // Callers can also present a raw quote. Keep an existing inquiry
    // objection intact and never pass a missing price into arithmetic.
    // A disputed meter is an explicit information request. It can still
    // be investigated, but cannot be admitted as a priced commitment.
    if (!p.objections.length && (!p.meter || p.meter.result?.status === "consistent") &&
        (cash === null || p.projectedNet === null))
      p.objections.push("Missing cash requirement or net estimate");
  }
  const including = new Map<StrategyProposal, bigint>();
  const terms = facts.filter(({p, cash}) => !p.objections.length && cash !== null && p.projectedNet !== null &&
    (!p.meter || p.meter.result?.status === "consistent")).sort((a, b) => keyOrder(a.p, b.p));
  const admitted = terms.map(row => row.p);
  const position = new Map(terms.map(row => [row.p, row.position]));
  function hold(reason: string) {
    for (const p of admitted) p.objections.push(reason);
    return { selected: [] as string[], best: 0n, including, incumbent: { net: "0", selected: [] as string[] }, limited: false };
  }
  if (headroom === null) return hold("Liquidity or funding proof missing");
  const cap = headroom;
  const shared = evidenceFamilies(admitted, cut);
  const resources = terms.map(({p, exposure}) => new Set([ref(exposure), ...(p.resourceRefs ?? [])]));
  const indexes = new Map(admitted.map((p, i) => [ref(p.key), i]));
  const bits = admitted.map((_, i) => 1n << BigInt(i));
  const members = (mask: bigint) => admitted.filter((_, i) => mask & bits[i]!);
  const entries = terms.map(({ p, last, cash }, i) => {
    let conflicts = 0n, family = 0n;
    for (const [j, other] of admitted.entries()) {
      if (i !== j && (wholeBook(p) || wholeBook(other) ||
          [...resources[i]!].some(id => resources[j]!.has(id)))) conflicts |= bits[j]!;
      if (shared(p, other)) family |= bits[j]!;
    }
    const required = new Set([i]);
    let missing = false;
    for (const j of required) {
      for (const id of admitted[j]!.requiredRefs ?? []) {
        const k = indexes.get(id);
        if (k === undefined || k === j) missing = true;
        else required.add(k);
      }
    }
    return { p, i, conflicts, family, required, missing, bit: bits[i]!, net: fixed(p.projectedNet!),
      cash: cash!, last };
  });
  const staffing = entries.some(e => e.p.posts?.length);
  function add(bundle: Bundle, entry: typeof entries[number], excluded: bigint): Bundle | undefined {
    if (entry.missing) return;
    let { mask, cash, net, count } = bundle;
    for (const j of entry.required) {
      const row = entries[j]!;
      if (mask & row.bit) continue;
      if ((excluded & row.bit) || (mask & row.conflicts) || row.missing) return;
      cash += row.cash;
      if (cash > cap) return;
      net += row.net;
      mask |= row.bit;
      count++;
    }
    if (staffing && !place(members(mask), probe)) return;
    return { mask, net, cash, count };
  }
  // A maximum for each exclusion mask, including the ordinary incumbent
  // used by production and a separate shock to every common source.
  const comparisons = new Map<bigint, { plan: Bundle; upper: bigint }>();
  function compare(mask: bigint) {
    if (!comparisons.has(mask)) comparisons.set(mask, { plan: empty, upper: 0n });
    return comparisons.get(mask)!;
  }
  const main = compare(0n);
  const ordinary = compare(entries.reduce((mask,e) => wholeBook(e.p) ? mask | e.bit : mask, 0n));
  const beforeMeter = compare(entries.reduce((mask,e) => e.p.meter ? mask | e.bit : mask, 0n));
  const scenarios = entries.map(e => ({ loss: compare(e.bit), shock: compare(e.family) }));
  function consider(bundle: Bundle) {
    if (bundle.net <= 0n) return;
    for (const [excluded, scenario] of comparisons) {
      if (!(excluded & bundle.mask) && better(bundle, scenario.plan)) scenario.plan = bundle;
    }
  }
  // A complete initial pass certifies feasibility individually. It also
  // protects a late, expensive option from prefix or time truncation.
  const candidates = entries.filter(e => {
    const seed = add(empty, e, 0n);
    if (!seed) e.p.objections.push(e.p.posts?.some(mask => !mask)
      ? "No available qualified unit for a required post" : "No feasible bundle with all required inputs");
    else consider(seed);
    return seed && e.net > 0n;
  }).sort((a,b) => {
    const delta = a.net * b.cash - b.net * a.cash || a.net - b.net;
    return delta > 0n ? -1 : delta < 0n ? 1 : a.i - b.i;
  });
  // Even a zero search budget retains a feasible multi-quote plan.
  let greedy = empty;
  for (const e of candidates) {
    const next = add(greedy, e, 0n);
    if (next && better(next, greedy)) { consider(next); greedy = next; }
  }
  let remaining = nodeLimit ?? (candidates.length <= 18 && !staffing ? 524288 : staffing ? 8192 : 32768);
  // A cash-efficient prefix may consume every qualified unit. Before
  // branching, also price a scarce post against the average cash per unit.
  // Rebuild each affected fallback from scratch. Otherwise a withdrawal
  // near the root can receive only a singleton before the budget runs out.
  if (staffing && candidates.length > 0 && 2 ** candidates.length > remaining && remaining >= 4 * candidates.length) {
    let units = entries.reduce((mask, e) => (e.p.posts ?? []).reduce((union, post) => union | post, mask), 0);
    let count = 0;
    while (units) { units &= units - 1; count++; }
    const costs = entries.map(e => cap * BigInt(e.p.posts?.length ?? 0) + e.cash * BigInt(count));
    const mixed = [...candidates].sort((a,b) => {
      const delta = a.net * costs[b.i]! - b.net * costs[a.i]! || a.net - b.net;
      return delta > 0n ? -1 : delta < 0n ? 1 : a.i - b.i;
    });
    const byNet = [...candidates].sort((a,b) => a.net === b.net ? a.i - b.i : a.net > b.net ? -1 : 1);
    const reserve = Math.ceil(remaining * 3 / 4);
    function pack(order: typeof candidates, excluded: bigint) {
      let bundle = empty;
      for (const e of order) {
        if (remaining <= reserve) break;
        if ((e.bit & (excluded | bundle.mask)) || (e.conflicts & bundle.mask)) continue;
        remaining--;
        const next = add(bundle, e, excluded);
        if (next && better(next, bundle)) { bundle = next; consider(next); }
      }
      return bundle;
    }
    const balanced = pack(mixed, 0n), byValue = pack(byNet, 0n);
    const bestOrder = better(balanced, byValue)
      ? better(balanced, greedy) ? mixed : candidates
      : better(byValue, greedy) ? byNet : candidates;
    for (const mask of comparisons.keys()) if (mask & main.plan.mask) pack(bestOrder, mask);
  }
  function search(start: number, bundle: Bundle, excluded: bigint) {
    while (start < candidates.length && (bundle.mask & candidates[start]!.bit)) start++;
    if (start === candidates.length) return;
    let upper = bundle.net, room = cap - bundle.cash;
    for (let i = start; i < candidates.length; i++) {
      const row = candidates[i]!;
      if ((row.bit & bundle.mask) || (row.conflicts & bundle.mask)) continue;
      // Fractional knapsack relaxes all remaining joint restrictions.
      // Floor to the exact smallest unit because every net is integral.
      if (row.cash > room) { upper += row.net * room / row.cash; break; }
      upper += row.net;
      room -= row.cash;
    }
    let useful = false;
    for (const [mask, scenario] of comparisons) {
      if (mask & bundle.mask) continue;
      if (upper < scenario.plan.net || (upper === scenario.plan.net && bundle.cash >= scenario.plan.cash &&
          bundle.count >= scenario.plan.count)) continue;
      if (remaining > 0) { useful = true; break; }
      if (upper > scenario.upper) scenario.upper = upper;
    }
    if (!useful) return;
    remaining--;
    const row = candidates[start]!;
    const next = add(bundle, row, excluded);
    if (next) { consider(next); search(start + 1, next, excluded); }
    search(start + 1, bundle, excluded | row.bit);
  }
  search(0, empty, 0n);
  // Keep a feasible incumbent on a tie. A whole-book switch needs a
  // strict gain, even when it uses less cash or fewer assignments.
  const best = ordinary.plan.net === main.plan.net ? ordinary.plan
    : beforeMeter.plan.net === main.plan.net ? beforeMeter.plan : main.plan;
  const picked = members(best.mask);
  const afterLoss = best.net - largestExposureLoss(picked);
  const amounts = [best.net, afterLoss, main.upper];
  if (gap !== null) {
    const target = fixed(gap);
    if (target > best.net) amounts.push(target - best.net);
    if (target > afterLoss) amounts.push(target - afterLoss);
  }
  let used = best.mask;
  const { positions: placement, shortage } = place(picked, probe)!;
  if (probe) {
    const post = placement.indexOf(-1);
    const vacancy = picked.flatMap(p => p.posts?.map((_, i) => ({ index: position.get(p)!, post: i })) ?? [])[post];
    return { selected: picked.map(p => p.key), best: best.net, including, limited: main.upper > best.net,
      incumbent: { net: decimal(ordinary.plan.net), selected: members(ordinary.plan.mask).map(p => p.key) },
      vacancy: vacancy && shortage !== undefined ? { ...vacancy, qualified: shortage, freeCash: cap - best.cash } : undefined };
  }
  const limited = main.upper > best.net;
  for (const e of entries) {
    if (!(best.mask & e.bit)) continue;
    const { loss, shock } = scenarios[e.i]!;
    const alt = loss.plan;
    const incomplete = loss.upper > alt.net;
    amounts.push(alt.net, loss.upper);
    used |= alt.mask | shock.plan.mask;
    e.p.allocation = {
      foregoneNet: decimal(best.net - alt.net), alternativeNet: decimal(alt.net),
      alternative: members(alt.mask).map(item => position.get(item)!),
      ...(e.p.posts?.length && { placement: placement.splice(0, e.p.posts.length) }),
      ...(e.last !== null && { latestStartAt: new Date(e.last).toISOString() }),
      ...(limited && { ceiling: decimal(main.upper) }),
      ...(incomplete && { alternativeCeiling: decimal(loss.upper) }),
      ...((e.family & best.mask) === e.bit && (e.family & alt.mask) !== 0n && !limited && shock.upper <= shock.plan.net &&
        { commonLoss: decimal(best.net - shock.plan.net), sharedEstimates: members(e.family).length }),
    };
  }
  if (amounts.some(n => decimal(n).length > 48)) {
    for (const p of picked) delete p.allocation;
    return hold("Bundle exceeds the supported amount range");
  }
  // Strict improvement prices need a separate forced-in comparison. A
  // profitable-subset bound alone misses negative prerequisites. Split only
  // if the full cash demand fits and no qualified post can couple components.
  // Omit these prices when the extra exhaustive pass cannot be bounded.
  if (!limited && nodeLimit === undefined && entries.length <= (staffing ? 12 : 18)) {
    const groups: bigint[] = [];
    if (staffing || entries.reduce((n, e) => n + e.cash, 0n) > cap) {
      groups.push((1n << BigInt(entries.length)) - 1n);
    } else for (const row of entries) {
      let mask = row.conflicts | row.bit;
      for (const j of row.required) mask |= bits[j]!;
      for (let i = groups.length - 1; i >= 0; i--) {
        if (!(mask & groups[i]!)) continue;
        mask |= groups[i]!;
        groups.splice(i, 1);
      }
      groups.push(mask);
    }
    for (const mask of groups) {
      const local = entries.filter(e => e.bit & mask);
      let optimum = 0n;
      function price(index: number, bundle: Bundle, excluded: bigint) {
        while (index < local.length && (bundle.mask & local[index]!.bit)) index++;
        if (index === local.length) {
          if (bundle.net > optimum) optimum = bundle.net;
          for (const e of local) if (e.bit & bundle.mask) {
            const previous = including.get(e.p);
            if (previous === undefined || previous < bundle.net) including.set(e.p, bundle.net);
          }
          return;
        }
        const entry = local[index]!;
        const next = add(bundle, entry, excluded);
        if (next) price(index + 1, next, excluded);
        price(index + 1, bundle, excluded | entry.bit);
      }
      price(0, empty, 0n);
      for (const e of local) {
        const forced = including.get(e.p);
        if (forced !== undefined) including.set(e.p, forced + best.net - optimum);
      }
    }
  }
  for (const e of entries) {
    if (!(used & e.bit) && e.net <= 0n && !entries.some(other => other !== e && other.required.has(e.i))) e.p.objections.push(nonpositiveContribution);
  }
  return { selected: picked.map(p => p.key), best: best.net, including, limited,
    incumbent: { net: decimal(ordinary.plan.net), selected: members(ordinary.plan.mask).map(p => p.key) } };
}

// Only a proven difference can move a lead ahead of another. Common
// evidence matters when the apparent substitute would fail with it.
export function reviewPriority(p: StrategyProposal) {
  const a = p.allocation;
  if (!a) return 0n;
  const margin = fixed(a.foregoneNet);
  if (a.alternativeCeiling) {
    const lower = margin + fixed(a.alternativeNet) - fixed(a.alternativeCeiling);
    return lower > 0n ? lower : 0n;
  }
  return a.commonLoss !== undefined ? fixed(a.commonLoss) : margin;
}

/** Dispatch heuristic, not a forecast of the cost of delay. Use remaining
 * actionable time, never the date of the eventual finance review. */
export function rankedInvestigations(proposals: StrategyProposal[], selected: string[], now = new Date()) {
  const remaining = (p: StrategyProposal) => p.allocation?.latestStartAt
    ? Date.parse(p.allocation.latestStartAt) - +now : Number.MAX_SAFE_INTEGER;
  return proposals.filter(p => !p.objections.length && p.cashRequired !== null && selected.includes(p.key)
    && remaining(p) > 0).sort((a, b) => {
    const left = reviewPriority(a), right = reviewPriority(b);
    const urgency = left * BigInt(remaining(b)) - right * BigInt(remaining(a));
    const difference = urgency || left - right ||
      fixed(a.allocation?.foregoneNet ?? "0") - fixed(b.allocation?.foregoneNet ?? "0") ||
      fixed(b.cashRequired!) - fixed(a.cashRequired!);
    return difference > 0n ? -1 : difference < 0n ? 1 : keyOrder(a, b);
  });
}
