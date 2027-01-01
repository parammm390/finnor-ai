import { economicRequirements, onlyProofException } from "./mandate-intake";
import type { Activity, MissionPolicyState } from "../../shared-types/src/mission-ports";

// This vocabulary can limit an already authorized activity. It cannot grant
// an operation, name an approver or turn an unknown restriction into consent.
const names = new Map<string, Activity>([
  ["acquisition", "acquisitions"], ["acquisitions", "acquisitions"], ["m&a", "acquisitions"],
  ["pricing", "pricing"], ["price", "pricing"], ["prices", "pricing"], ["price changes", "pricing"],
  ["buyer contact", "contact"], ["contact", "contact"], ["outreach", "contact"],
  ["capacity", "capacity"], ["procurement", "procurement"],
]);
function classify(text: string) {
  return names.get(text.trim().toLowerCase().replace(/\s+/g, " "));
}
export function activityFor(lever: string, explicit?: Activity): Activity {
  const known = classify(lever);
  if (known && explicit && known !== explicit) return "other";
  return known ?? explicit ?? "other";
}

type ProhibitionMode = "imperative" | "state_preservation" | "universal";
type PolicyClause =
  | { kind: "instruction" | "proof_exception" | "completion_gate"; text: string }
  | { kind: "prohibition"; mode: ProhibitionMode | "unclassified"; text: string;
      subjects: readonly { text: string; activity: Activity }[] };

const imperative = /^(?:freeze|suspend|stop|pause|block|halt|prohibit|do not|don't)\b\s*/;
const universal = /^(?:never|no|without|zero)\b\s*/;
const stateVerb = /^(?:keep(?:ing)?|hold(?:ing)?|leave|leaving|maintain(?:ing)?)\b\s*/;
const state = /\s+(?:fixed|constant|untouched|unchanged|off|steady|frozen|as[ -]is|where (?:it is|they are)|at (?:its |their )?current levels?)$/;
const currentState = /^(?:the )?(?:current|existing)\s+(.+)$/;
const completion = /^(?:do not|don't|never) (?:mark (?:this |the )?(?:work|objective|task) (?:as )?(?:complete|done)|close|finish|complete)(?: (?:this|the) (?:work|objective|task))? (?:until|unless|before) (.+)$/;
const introduction = /^(?:please\s+)?(?:freeze|suspend|stop|pause|block|halt|prohibit|do\s+not|don['’]t|never|no|zero|without|keep(?:ing)?|hold(?:ing)?|leave|leaving|maintain(?:ing)?)\b/i;
const conjunction = /(?:,\s*|\s+)(?:(?:but|while|and|yet|however|although|then)\s+)?/gi;
const connective = /(?:,|\b(?:but|while|and|yet|however|although|then)\b)/i;
const adjacentIntro = /^(?:without|keeping|holding|leaving|maintaining)\b/i;
const scalarNegation = /\b(?:no (?:less|more) than|no later than|no earlier than|zero (?:net profit|cash|receipts?|collections?))\b|\bno\.(?=\s*\d)/g;
const detachedNegation = /\b(?:freeze|suspend|stop|pause|block|halt|prohibit|do not|don't|never|without|no|zero|(?:must|shall|may|should) not|not (?:allowed|permitted|authorized)|forbid(?:den)?|ban(?:ned)?)\b/;

function* clauses(instruction: string) {
  let start = 0;
  for (const match of instruction.matchAll(/[.;!?\r\n]/g)) {
    if (match[0] === ".") {
      const before = instruction.slice(start, match.index);
      const after = instruction.slice(match.index + 1);
      if (/\d$/.test(before) && /^\d/.test(after)) continue;
      if (/\b(?:[a-z]\.)*[a-z]$/i.test(before) && /^[a-z]\./i.test(after)) continue;
      if (/\b(?:e\.g|i\.e|vs|cf|mr|mrs|ms|dr|inc|ltd|corp|co|no|(?:[a-z]\.)+[a-z])$/i.test(before) &&
          !introduction.test(after.trimStart())) continue;
    }
    yield* embeddedClauses(instruction.slice(start, match.index));
    start = match.index + 1;
  }
  yield* embeddedClauses(instruction.slice(start));
}

function* embeddedClauses(sentence: string) {
  let start = 0;
  for (const match of sentence.matchAll(conjunction)) {
    const index = match.index + match[0].length;
    const rest = sentence.slice(index);
    if (!introduction.test(rest) || (!connective.test(match[0]) && !adjacentIntro.test(rest))) continue;
    const head = sentence.slice(start, match.index).trim();
    if (head) yield head;
    start = index;
  }
  const tail = sentence.slice(start).trim();
  if (tail) yield tail;
}

function classifySubject(subject: string) {
  const noun = subject.replace(/^(?:start|starting|initiate|initiating|resume|resuming|continue|continuing) /, "")
    .replace(/^(?:any |all |the |further |new |more )+/, "");
  return classify(noun) ??
    (/^(?:change|changing|alter|altering|adjust|adjusting|modify|modifying|update|updating) (?:the )?prices?$/.test(noun) ? "pricing" :
      /^(?:contact|contacting|reach out to|reaching out to) (?:the )?(?:buyers?|customers?|suppliers?)$/.test(noun) ? "contact" :
      "other");
}

function parseClause(text: string): PolicyClause {
  const phrase = text.toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ").replace(/^please /, "");
  if (onlyProofException(text)) return { kind: "proof_exception", text };
  const gate = completion.exec(phrase);
  if (gate && !/\b(?:and|or|except|freeze|block|stop|suspend|do not|don't|never)\b|,/.test(gate[1]!)) {
    const terms = economicRequirements(text);
    if (!terms.unbound && (terms.collections || terms.incremental || terms.liquidity || terms.obligations))
      return { kind: "completion_gate", text };
  }
  const prohibition = (mode: ProhibitionMode | "unclassified", subject: string): PolicyClause => ({
    kind: "prohibition", mode, text,
    subjects: subject.split(/\s+(?:and|or)\s+|\s*,\s*(?:(?:and|or)\s+)?/).map(part => ({
      text: part.trim(), activity: mode === "unclassified" ? "other" : classifySubject(part.trim()),
    })),
  });
  if (imperative.test(phrase)) return prohibition("imperative", phrase.replace(imperative, ""));
  const preservation = phrase.replace(stateVerb, "");
  if (preservation !== phrase) {
    if (state.test(preservation)) return prohibition("state_preservation", preservation.replace(state, ""));
    const current = currentState.exec(preservation);
    if (current) return prohibition("state_preservation", current[1]!);
    if (classifySubject(preservation) !== "other") return prohibition("unclassified", preservation);
  }
  const nonScalar = phrase.replace(scalarNegation, "");
  if (universal.test(nonScalar)) return prohibition("universal", nonScalar.replace(universal, ""));
  if (detachedNegation.test(nonScalar)) return prohibition("unclassified", phrase);
  return { kind: "instruction", text };
}

export function parsePolicyAST(instruction: string): readonly PolicyClause[] {
  return [...clauses(instruction)].map(parseClause);
}

type PolicyDenialReason = "Frozen by the current owner" | "Confirm the scope of the restriction" | "Reserved decision review";
const checkedActivity = Symbol("policy-checked activity");
const clearedSelection = Symbol("policy-cleared selection");

export type PolicyCheckedActivity = Readonly<{
  [checkedActivity]: true;
  activity: Activity;
  policyEpoch: number;
  policyInputId: string;
}>;
export type PolicyClearedSelection<T> = Readonly<{
  [clearedSelection]: true;
  selection: Readonly<T>;
  activity: PolicyCheckedActivity;
}>;
export type PolicyDenial = Readonly<{ permitted: false; activity: Activity; reason: PolicyDenialReason }>;

function denial(activity: Activity, reserved: readonly string[] | undefined, policy?: MissionPolicyState): PolicyDenialReason | null {
  if (policy?.frozen.length) {
    if (activity !== "other" && policy.frozen.includes(activity)) return "Frozen by the current owner";
    // Keep an unclassified proposal ineligible without telling the owner
    // that they explicitly froze an activity they never mentioned.
    if (activity === "other" || policy.frozen.includes("other")) return "Confirm the scope of the restriction";
  }
  if (!reserved || reserved.some(item => {
    const subject = classify(item);
    return !subject || subject === activity || activity === "other";
  })) return "Reserved decision review";
  return null;
}

export function checkPolicy(activity: Activity, reserved: readonly string[] | undefined, policy: MissionPolicyState | undefined):
  { permitted: true; token: PolicyCheckedActivity } | PolicyDenial {
  if (!policy) return { permitted: false, activity, reason: "Confirm the scope of the restriction" };
  const reason = denial(activity, reserved, policy);
  if (reason) return { permitted: false, activity, reason };
  return { permitted: true, token: Object.freeze({
    [checkedActivity]: true as const, activity, policyEpoch: policy.epoch, policyInputId: policy.inputId,
  }) };
}

export function checkPolicySelection<T extends { lever: string; activity?: Activity }>(
  selection: T, reserved: readonly string[] | undefined, policy: MissionPolicyState | undefined,
): { permitted: true; selection: PolicyClearedSelection<T> } | PolicyDenial {
  const snapshot = Object.freeze({ ...selection });
  const checked = checkPolicy(activityFor(snapshot.lever, snapshot.activity), reserved, policy);
  if (!checked.permitted) return checked;
  return { permitted: true, selection: Object.freeze({
    [clearedSelection]: true as const, selection: snapshot, activity: checked.token,
  }) };
}

export function restriction(activity: Activity, reserved: string[] | undefined, policy?: MissionPolicyState) {
  return denial(activity, reserved, policy);
}

export function revisePolicy(previous: MissionPolicyState | undefined, inputId: string, instruction: string, acceptance = false): MissionPolicyState {
  const requirements = economicRequirements(instruction);
  if (previous) {
    // Re-evaluate the last immutable direction as well as retaining all
    // saved duties. Older readers may not have parsed every condition.
    for (const prior of [previous.requirements, economicRequirements(previous.instruction)]) {
      if (prior) for (const key of Object.keys(prior) as (keyof typeof prior)[]) requirements[key] ||= prior[key];
    }
  }
  const frozen = new Set(previous?.frozen ?? []);
  for (const wording of [previous?.instruction, instruction]) {
    if (wording === undefined) continue;
    for (const clause of parsePolicyAST(wording)) {
      if (clause.kind === "prohibition") for (const { activity } of clause.subjects) frozen.add(activity);
    }
  }
  // A continuation is never a permission or the restoration of a frozen right.
  return { version: 1, epoch: acceptance && !previous ? 1 : (previous?.epoch ?? 1) + 1, inputId, instruction, requirements, frozen: [...frozen].sort() };
}
