import { inferRepair, repairPaths } from "../../../shared-types/src/learn-repair";
import { runRepair, replayRecipe, type Recipe } from "../../../shared-types/src/repair-rule";
import { hash, type Capability, type Demand, type ConstructedOffer, type GrowthInput, type CommercialEvent } from "./contracts";

type Jobs = NonNullable<Capability["archive"]>["jobs"];
function desksFor(jobs: Jobs) {
  const desks = new Map<string, Jobs>();
  for (const job of jobs) {
    if (!desks.has(job.desk)) desks.set(job.desk, []);
    desks.get(job.desk)!.push(job);
  }
  return desks;
}

// Independent enumeration for the checker. It does not read the compiler's
// winning path, candidate ordering, stored recipe or search-complete flag.
function* auditPaths(desks: Map<string, Jobs>): Generator<Recipe> {
  const rules = [...desks.values()].flatMap(rows => inferRepair(rows) ?? []);
  for (const a of rules) {
    yield [a];
    for (const b of rules) if (a !== b) {
      yield [a, b];
      for (const c of rules) if (c !== a && c !== b) yield [a, b, c];
    }
  }
}

function* candidates(desks: Map<string, Jobs>): Generator<Recipe> {
  for (const path of repairPaths(desks)) yield path.map(stage => stage.rule);
}

function match(cap: Capability, demand: Demand, audit: boolean): Recipe | undefined {
  const sample = demand.exercise, archive = cap.archive;
  if (!sample || !archive || !archive.permittedBuyers.includes(demand.buyerIds[0]!)
    || archive.jobs.some(r => sample.inputs.includes(r.before))) return;
  const desks = desksFor(archive.jobs);
  const matches = new Map<string, Recipe>();
  // Both paths enumerate at most 6 + 30 + 120 distinct permutations.
  for (const recipe of audit ? auditPaths(desks) : candidates(desks)) {
    const outputs = sample.inputs.map(input => {
      if (audit) return replayRecipe(recipe, input);
      for (const step of recipe) {
        const output = runRepair(step, input);
        if (!output || output.length > 128) return null;
        input = output;
      }
      return input;
    });
    if (outputs.includes(null) || new Set(outputs).size < 2 || hash(outputs) !== sample.resultDigest) continue;
    matches.set(hash(recipe), recipe);
    if (matches.size > 1) return;
  }
  return matches.values().next().value;
}

// There is no supplied matching outcome label. Derive ephemeral coverage
// edges from performance before running the existing capacity allocator.
// The source, accounting, search limits and party identities remain original.
export function assessTransfers(raw: GrowthInput, audit = false) {
  const recipes = new Map<string, Recipe>();
  const key = (cap: string, demand: string) => JSON.stringify([cap, demand]);
  const get = (cap: string, demand: string) => recipes.get(key(cap, demand));
  if (!raw.demands.some(d => d.exercise)) return { input: raw, get };
  const label = (d: Demand) => "exercise-" + hash([d.id, d.buyerIds, d.exercise]);
  const capabilities = raw.capabilities.map(cap => {
    const outcomeIds: string[] = [];
    if (raw.permittedCapabilityIds.includes(cap.id)) for (const demand of raw.demands) {
      const recipe = match(cap, demand, audit);
      if (!recipe) continue;
      recipes.set(key(cap.id, demand.id), recipe);
      outcomeIds.push(label(demand));
    }
    return { ...cap, outcomeIds };
  });
  const demands = raw.demands.map(d => ({ ...d, outcomeIds: [label(d)] }));
  return { input: { ...raw, capabilities, demands }, get };
}

export function checkInspection(input: GrowthInput, offer: ConstructedOffer, recipe: Recipe,
  event: Extract<CommercialEvent, { kind: "DELIVERY_ACCEPTANCE" }>) {
  const inspection = event.inspection;
  const target = input.demands.find(d => d.id === offer.demandId);
  if (!target?.exercise || !offer.inspection || !inspection || event.quantity !== 1
    || target.buyerIds[0] !== event.buyerId || event.deliveredSourceIds.length !== 1
    || hash(recipe) !== offer.inspection.recipeDigest || target.exercise.inputs.includes(inspection.input)
    || input.capabilities.some(c => c.archive?.jobs.some(j => j.before === inspection.input))) return false;
  const commitment = hash({ scope: input.scope, buyerId: event.buyerId, demandId: target.id, ...inspection });
  return commitment === target.exercise.inspectionDigest && commitment === offer.inspection.inspectionDigest
    && replayRecipe(recipe, inspection.input) === inspection.output;
}
