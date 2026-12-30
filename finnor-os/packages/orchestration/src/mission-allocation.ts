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
export function opportunityTerms(item: Opportunity) {
  return {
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

type Bundle = { mask: number; count: number; net: bigint; cash: bigint };

function better(a: Bundle, b: Bundle) {
  if (a.net !== b.net) return a.net > b.net;
  if (a.cash !== b.cash) return a.cash < b.cash;
  return a.count < b.count;
}

const keyOrder = (a: StrategyProposal, b: StrategyProposal) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

/** One traversal of the admitted cut computes both the best feasible bundle
 * and the best substitute for every lead. Losing one lead may strand other
 * work or free enough capital for an entirely different combination. */
export function allocateInvestigations(checked: StrategyProposal[], headroom: bigint | null, mandate: AcceptedMandate,
  now: Date, gap: string | null) {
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
    if (!p.objections.length && (cash === null || p.projectedNet === null))
      p.objections.push("Missing cash requirement or net estimate");
  }
  const terms = facts.filter(row => !row.p.objections.length).sort((a,b) => keyOrder(a.p,b.p));
  const admitted = terms.map(row => row.p);
  const empty = { mask: 0, count: 0, cash: 0n, net: 0n };
  const including = new Map<StrategyProposal,bigint>();
  // The source contract admits 16 records plus two mutually exclusive capacity options.
  // Never truncate a larger problem and imply that the remainder was priced.
  function hold(reason: string) {
    for (const p of admitted) p.objections.push(reason);
    return { selected: [] as string[], best: 0n, including };
  }
  if (headroom === null) return hold("Liquidity or funding proof missing");
  if (admitted.length > 18 || (admitted.length === 18 &&
      !["capacity/internal", "capacity/schedule"].every(k => admitted.some(p => p.key === k && p.exposure === "capacity")))) return hold("Review the allocation scope before comparing this many quotes");
  const cap = headroom;
  // An exposure can also be named as a resource. Only skip hashing
  // when there are no opaque references to compare against it.
  const opaque = admitted.some(p => p.resourceRefs?.length);
  const indexes = new Map<string, number>();
  if (admitted.some(p => p.requiredRefs?.length)) admitted.forEach((p,i) => indexes.set(ref(p.key),i));
  const users = new Map<string, number>();
  const entries = terms.map(({ p, exposure, last, cash, position }, i) => {
    let conflicts = 0, required = 0;
    for (const resource of [opaque ? ref(exposure) : exposure, ...(p.resourceRefs ?? [])]) {
      const prior = users.get(resource) ?? 0;
      conflicts |= prior;
      users.set(resource, prior | (1 << i));
    }
    for (const id of p.requiredRefs ?? []) {
      const j = indexes.get(id);
      // Outside the set, so a missing or self-required input is infeasible.
      required |= 1 << (j === undefined || j === i ? admitted.length : j);
    }
    return { conflicts, required, net: fixed(p.projectedNet!), cash: cash!, last, position };
  });

  // A binding budget connects even physically independent offers. Otherwise
  // split the undirected conflict/dependency graph. Each local optimum adds
  // to the other optima, including in every forced-in and forced-out cut.
  const all = (1 << entries.length) - 1;
  const coupled = entries.reduce((sum,e) => sum + e.cash, 0n) > cap;
  const components: number[] = [];
  if (coupled) components.push(all);
  else for (const [i, item] of entries.entries()) {
    let group = ((1 << i) | item.conflicts | item.required) & all;
    for (let k = components.length - 1; k >= 0; k--) {
      if (!(group & components[k]!)) continue;
      group |= components[k]!;
      components.splice(k, 1);
    }
    components.push(group);
  }

  const without = entries.map((): Bundle => empty);
  let feasible = 0;
  const winners = components.map(group => {
    let local: Bundle = empty;
    const ids: number[] = [];
    for (let i = 0; i < entries.length; i++) if (group & (1 << i)) ids.push(i);
    function search(start: number, current: Bundle, required: number) {
      if ((required & current.mask) === required) {
        feasible |= current.mask;
        if (better(current, local)) local = current;
        for (const i of ids) {
          if (current.mask & (1 << i)) {
            const p = admitted[i]!, value = including.get(p);
            if (value === undefined || current.net > value) including.set(p,current.net);
          } else if (better(current, without[i]!)) without[i] = current;
        }
      }
      // Preserve the original ascending-key traversal for exact ties.
      for (let j = start; j < ids.length; j++) {
        const i = ids[j]!, item = entries[i]!, cash = current.cash + item.cash;
        if (cash > cap || (current.mask & item.conflicts)) continue;
        search(j + 1, { mask: current.mask | (1 << i), net: current.net + item.net,
          cash, count: current.count + 1 }, required | item.required);
      }
    }
    search(0, empty, 0);
    return { ids, local };
  });
  const best = winners.reduce((sum, { local }) => ({
    mask: sum.mask | local.mask, net: sum.net + local.net, cash: sum.cash + local.cash, count: sum.count + local.count,
  }), empty);
  for (const { ids, local } of winners) {
    for (const i of ids) {
      const alt = without[i]!, p = admitted[i]!, forced = including.get(p);
      if (forced !== undefined) including.set(p, forced + best.net - local.net);
      without[i] = { mask: alt.mask | (best.mask & ~local.mask), net: alt.net + best.net - local.net,
        cash: alt.cash + best.cash - local.cash, count: alt.count + best.count - local.count };
    }
  }
  const picked = admitted.filter((_, i) => best.mask & (1 << i));
  const afterLoss = best.net - largestExposureLoss(picked);
  const amounts = [best.net, afterLoss];
  if (gap !== null) {
    const target = fixed(gap);
    if (target > best.net) amounts.push(target - best.net);
    if (target > afterLoss) amounts.push(target - afterLoss);
  }
  const range = "Bundle exceeds the supported amount range";
  if (amounts.some(n => decimal(n).length > 48)) return hold(range);
  let used = best.mask;
  const allocations = new Map<StrategyProposal, NonNullable<StrategyProposal["allocation"]>>();
  for (const [i, alt] of without.entries()) {
    if (!(best.mask & (1 << i))) continue;
    const foregoneNet = decimal(best.net - alt.net), alternativeNet = decimal(alt.net);
    if (foregoneNet.length > 48 || alternativeNet.length > 48) return hold(range);
    used |= alt.mask;
    const alternative: number[] = [];
    for (let j = 0; j < entries.length; j++) if (alt.mask & (1 << j)) alternative.push(entries[j]!.position);
    const last = entries[i]!.last;
    allocations.set(admitted[i]!, { foregoneNet, alternativeNet, alternative,
      ...(last !== null && { latestStartAt: new Date(last).toISOString() }) });
  }
  // Publish nothing until every alternative fits the amount contract.
  for (const [i, p] of admitted.entries()) {
    if (!(feasible & (1 << i))) p.objections.push("No feasible bundle with all required inputs");
    const allocation = allocations.get(p);
    if (allocation) p.allocation = allocation;
    else if (!(used & (1 << i)) && entries[i]!.net <= 0n) p.objections.push("Nonpositive contribution after costs");
  }
  return { selected: picked.map(p => p.key), best: best.net, including };
}

/** Dispatch heuristic, not a forecast of the cost of delay. Use remaining
 * actionable time, never the date of the eventual finance review. */
export function rankedInvestigations(proposals: StrategyProposal[], selected: string[], now = new Date()) {
  const remaining = (p: StrategyProposal) => p.allocation?.latestStartAt
    ? Date.parse(p.allocation.latestStartAt) - +now : Number.MAX_SAFE_INTEGER;
  return proposals.filter(p => !p.objections.length && p.cashRequired !== null && selected.includes(p.key)
    && remaining(p) > 0).sort((a, b) => {
    const left = fixed(a.allocation?.foregoneNet ?? "0"), right = fixed(b.allocation?.foregoneNet ?? "0");
    const urgency = left * BigInt(remaining(b)) - right * BigInt(remaining(a));
    const difference = urgency || left - right || fixed(b.cashRequired!) - fixed(a.cashRequired!);
    return difference > 0n ? -1 : difference < 0n ? 1 : keyOrder(a, b);
  });
}
