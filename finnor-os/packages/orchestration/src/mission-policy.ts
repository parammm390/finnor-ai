import { economicRequirements, onlyProofException } from "./mandate-intake";
import type { Activity, MissionPolicyState } from "../../shared-types/src/mission-ports";

// This vocabulary can limit an already authorized activity. It cannot grant
// an operation, name an approver or turn an unknown restriction into consent.
const names = new Map<string, Activity>([
  ["acquisition", "acquisitions"], ["acquisitions", "acquisitions"], ["m&a", "acquisitions"],
  ["pricing", "pricing"], ["price", "pricing"], ["price changes", "pricing"],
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

export function restriction(activity: Activity, reserved: string[] | undefined, policy?: MissionPolicyState) {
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
  for (const clause of instruction.split(/[.;!\n]+/)) {
    if (onlyProofException(clause)) continue;
    // A gate on closing the Work does not freeze unrelated investigations.
    // Mixed prohibitions and unclear scopes still go through the normal guard.
    const completion = /^(?:please )?(?:do not|don['’]t|never) (?:mark (?:this |the )?(?:work|objective|task) (?:as )?(?:complete|done)|close|finish|complete)(?: (?:this|the) (?:work|objective|task))? (?:until|unless|before) (.+)$/i.exec(clause.trim());
    if (completion && !/\b(?:and|or|except|freeze|block|stop|suspend|do not|don['’]t|never)\b|,/i.test(completion[1]!)) {
      const terms = economicRequirements(clause);
      if (!terms.unbound && (terms.collections || terms.incremental || terms.liquidity || terms.obligations)) continue;
    }
    const match = /^(?:please\s+)?(?:freeze|suspend|stop|pause|block|do not(?: start| initiate)?|don['’]t|halt|prohibit)\s+(.+)$/i.exec(clause.trim());
    if (!match) {
      if (/\b(freeze|suspend|prohibit|halt|block|do not|don['’]t)\b/i.test(clause)) frozen.add("other");
      continue;
    }
    for (const name of match[1]!.split(/\s+and\s+|,/i)) frozen.add(classify(name.replace(/^all\s+/i, "")) ?? "other");
  }
  // A continuation is never a permission or the restoration of a frozen right.
  return { version: 1, epoch: acceptance && !previous ? 1 : (previous?.epoch ?? 1) + 1, inputId, instruction, requirements, frozen: [...frozen].sort() };
}
