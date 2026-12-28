import { z } from "zod";
import type { DecisionFacts } from "../../shared-types/src/decision";

// Ports are independent of owner text, buyer identities, dates and prices.
// The closed worker searches the type graph, then interprets the admitted
// path. No document can supply a program, a contact grant or an answer.
export const Port = z.enum([
  "states",
  "strategies",
  "signals",
  "risk",
  "payoffs",
  "partitions",
  "tree",
  "policy",
  "projects",
  "vectors",
  "screened",
  "margins",
  "frontier",
  "allocation",
  "alternatives",
  "windows",
  "orders",
  "capacity",
  "test",
  "rights",
  "common",
  "eligible",
  "now",
  "accepted",
  "value",
  "choice",
  "recommendation",
]);
export const Step = z.enum([
  "net_scenarios",
  "partition_signals",
  "optimize_branches",
  "stress_forecast",
  "screen_day",
  "price_projects",
  "fit_vectors",
  "stress_limits",
  "intersect",
  "require_duration",
  "maximize_net",
  "enforce_dates",
  "pack",
  "repack",
  "price_signal",
  "require_permission",
]);
export const Problem = z
  .object({
    given: z.array(Port).min(1).max(6),
    goal: z.enum(["policy", "choice", "recommendation", "allocation"]),
    steps: z.array(Step).max(8),
  })
  .strict();
export type Problem = z.infer<typeof Problem>;
export function problem(facts: DecisionFacts): Problem {
  if ("states" in facts) return { given: ["states", "strategies", "signals", "risk"], goal: "policy", steps: [] };
  if ("choices" in facts) return { given: ["alternatives", "windows"], goal: "choice", steps: [] };
  if ("projects" in facts)
    return {
      given: facts.projects.some((p) => p.requirements) ? ["projects", "vectors", "windows"] : ["screened", "vectors"],
      goal: "allocation",
      steps: [],
    };
  const constrained = facts.orders.some((o) => o.requirements);
  return {
    given: constrained
      ? ["orders", "windows", "capacity", "test", "rights"]
      : ["eligible", "capacity", "test", "rights"],
    goal: "recommendation",
    steps: [],
  };
}

// A capacity holdback is an additional restriction, never a source of
// capacity. Consume it in full or decline the request.
export function reserveClause(text: string) {
  return / (?:and )?(?:keep|leave|hold) ([1-9][0-9]{0,8}) units? of ([a-z][a-z0-9_-]{0,23}) (?:free|unused|in reserve|available)[.?]?$/i.exec(
    text,
  );
}

// Accept an affirmative request for one bounded comparison. Select from
// typed records only after the requested objective agrees with their roles.
export function decisionIntent(text: string): Problem["goal"] | null {
  if (
    text.length > 384 ||
    !/^(?:please )?(?:compare|choose|decide|rank|evaluate|assess|value|price|recommend|find|which|should we|is|would|what) [a-z0-9_ -]+[.?]?$/i.test(
      text,
    ) ||
    /\b(?:not|no|never|without|ignore|avoid|except|instead|unless|if|then|cancel|skip|delete|send|email|pay|run|override|approve|book|execute|contact|pretend|disregard|exclude|omit|negate|bypass|online|web|news|latest|public|sources?|competitor|benchmark|cite|instead|except|discard|transmit|publish|purchase-order)\b/i.test(
      text,
    )
  )
    return null;
  const reserve = reserveClause(text);
  if (reserve) text = text.slice(0, reserve.index);
  if (
    /\d|\b(?:and|or|excepting|minus|save|retain|protect|omit|excluding|limited to|hold|reserve|keep|leave|remaining|aside|less than|at least|at most|more than|only|must|include|but|provided|subject to|favor|prefer|avoid|despite|before|until|beyond|under no|instead of|mandatory(?! permits?\b)|neither|cannot|dont|do not|disallow|forbid)\b/i.test(
      text,
    )
  )
    return null;
  if (
    /\b(?:scenarios?|signals|uncertainty|contingent|information|investigations?|tests|evidence)\b/i.test(text) &&
    /\b(?:expected net (?:return|value|payoff|contribution|margin|gain|profit|benefit)|net expected (?:value|payoff|return)|expected value after costs)\b/i.test(
      text,
    )
  ) {
    return !reserve &&
      !/\b(?:minimum|minimi[zs]\w*|lowest|worst|risk|ratio|gross|return on|volume|revenue|median|variance|fastest|cheapest)\b/i.test(
        text,
      )
      ? "policy"
      : null;
  }
  const information =
    /\b(?:test|trial|probe|survey|experiment|sample|signal|inspection|information|research|pilot)\b/i.test(text) &&
    /\b(?:value|worth|fallback|alternative|cost|payoff|upside|capacity|backup|buy|purchase|outcome|benefit|gain|margin)\b/i.test(
      text,
    );
  const timing =
    /\b(?:window|windows|overlap|simultaneous|together|joint|concurrent|coincide|simultaneously|common|same time|jointly|intersection)\b/i.test(
      text,
    ) &&
    /\b(?:approvals?|requirements?|dependencies|permits?|prerequisites?|permissions?|constraints?|clearances?|availability|deadlines?|dates?|licenses?|eligible|eligibility|valid|feasible|feasibility|slots?)\b/i.test(
      text,
    );
  const allocation =
    /\b(?:mix|combination|portfolio|subset|projects|bundle|allocation|set of|selection)\b/i.test(text) &&
    /\b(?:resource[s]?|limits?|budgets?|constraints?|capacity|capacities|bottlenecks?|quotas?|caps?)\b/i.test(text) &&
    /\b(?:best|most|optimal|maximi[zs]\w*|highest|largest|greatest|profitable)\b/i.test(text) &&
    !/\b(?:least|minimum|minimi[zs]\w*|revenue|risk|gross|volume|fastest|count|exactly|ratios?|return on|roi|cheapest)\b/i.test(
      text,
    );
  if (allocation) return information ? null : "allocation";
  if (reserve) return null;
  return information ? "recommendation" : timing ? "choice" : null;
}
