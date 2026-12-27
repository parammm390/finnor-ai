import { DecisionFacts, type ScenarioFacts } from "../../shared-types/src/decision";

// Rectangular exports have one row per state and possible action. Repeated
// facts must agree. No implicit probabilities, zero fill, row-order joins,
// fuzzy currency conversion or attachment-defined transformations.
export function readScenarioMatrix(raw: unknown[]): ScenarioFacts | null {
  if (raw.length < 2 || raw.length > 100) return null;
  const first = raw[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) return null;
  const probes = Object.keys(first)
    .filter((k) => /^signal_[a-z][a-z0-9_-]{0,23}$/i.test(k))
    .map((k) => k.slice(7))
    .sort();
  if (!probes.length || probes.length > 4) return null;
  const common = [
    "currency",
    "day",
    "cash_limit_minor",
    "floor_minor",
    ...probes.flatMap((p) => ["fee_minor_" + p, "delay_days_" + p]),
  ];
  const byState = ["weight_bps", ...probes.map((p) => "signal_" + p)];
  const byStrategy = ["cost_minor", "expires_on"];
  const fields = [...common, ...byState, ...byStrategy, "state", "strategy", "contribution_minor"];
  type Row = Record<string, unknown>;
  const equal = (cols: string[], a: Row, b: Row) => cols.every((c) => a[c] === b[c]);
  const head = first as Row;
  const states = new Map<string, Row>(),
    strategies = new Map<string, Row>(),
    scores = new Map<string, Map<string, number>>();
  for (const item of raw) {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      Object.keys(item).length !== fields.length ||
      fields.some((f) => !Object.hasOwn(item, f))
    )
      return null;
    const row = item as Row;
    const { state, strategy, contribution_minor: v } = row;
    if (
      typeof state !== "string" ||
      typeof strategy !== "string" ||
      typeof v !== "number" ||
      !equal(common, head, row) ||
      !equal(byState, states.get(state) ?? row, row) ||
      !equal(byStrategy, strategies.get(strategy) ?? row, row) ||
      probes.some((p) => typeof row["signal_" + p] !== "boolean")
    )
      return null;
    states.set(state, row);
    strategies.set(strategy, row);
    const column = scores.get(strategy) ?? new Map<string, number>();
    if (column.has(state)) return null;
    column.set(state, v);
    scores.set(strategy, column);
  }
  if (states.size * strategies.size !== raw.length) return null;
  const keys = [...states.keys()].sort();
  const parsed = DecisionFacts.safeParse({
    schema: "finnor.decision-facts.v1",
    currency: head.currency,
    day: head.day,
    cashLimitMinor: head.cash_limit_minor,
    floorMinor: head.floor_minor,
    states: keys.map((id) => ({ id, weightBps: states.get(id)!.weight_bps })),
    strategies: [...strategies.keys()]
      .sort()
      .map((id) => ({
        id,
        costMinor: strategies.get(id)!.cost_minor,
        expiresOn: strategies.get(id)!.expires_on,
        contributionMinor: keys.map((k) => scores.get(id)!.get(k)),
      })),
    probes: probes.map((id) => ({
      id,
      feeMinor: head["fee_minor_" + id],
      delayDays: head["delay_days_" + id],
      yes: keys.filter((k) => states.get(k)!["signal_" + id]),
    })),
  });
  return parsed.success && "states" in parsed.data ? parsed.data : null;
}

// Emit a fixed reason only after recognizing the scalar roles. Do not quote
// the contents of a bad attachment back into a request or a model prompt.
export function matrixGap(raw: unknown[]) {
  if (raw.length < 2 || raw.length > 100) return null;
  const states = new Map<string, number>(),
    pairs = new Set<string>(),
    actions = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as RowLike;
    if (
      Object.keys(row).some(
        (k) =>
          !/^(?:currency|day|cash_limit_minor|floor_minor|state|strategy|weight_bps|cost_minor|expires_on|contribution_minor|(?:signal|fee_minor|delay_days)_[a-zA-Z][a-zA-Z0-9_-]{0,23})$/.test(
            k,
          ),
      ) ||
      typeof row.state !== "string" ||
      typeof row.strategy !== "string" ||
      ![row.state, row.strategy].every((x) => /^[a-z][a-z0-9_-]{0,23}$/i.test(x)) ||
      typeof row.weight_bps !== "number" ||
      typeof row.contribution_minor !== "number" ||
      !Object.keys(row).some((k) => k.startsWith("signal_"))
    )
      return null;
    const key = row.state + "/" + row.strategy;
    if (pairs.has(key)) return "DUPLICATE_CELL";
    if (states.has(row.state) && states.get(row.state) !== row.weight_bps) return "PROBABILITY_MASS";
    states.set(row.state, row.weight_bps);
    actions.add(row.strategy);
    pairs.add(key);
  }
  if (states.size * actions.size !== pairs.size) return "MISSING_CELL";
  if ([...states.values()].reduce((x, y) => x + y, 0) !== 10000) return "PROBABILITY_MASS";
  return null;
}
type RowLike = Record<string, unknown>;
