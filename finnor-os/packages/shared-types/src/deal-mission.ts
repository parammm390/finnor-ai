/** The three simple Deal checks have deliberately limited semantics.
 * A payment, renewal or other effect needs its own acceptance contract. */
export const dealChecks = {
  closing_readiness: {
    sample: "Confirm closing readiness for this deal.",
    request: /^(?:confirm|check|verify|ensure) (?:the )?(?:deal(?:'s)? )?closing readiness(?: is eligible)?(?: for (?:this|the selected) deal)?$|^(?:confirm|verify|ensure) (?:that )?(?:this|the selected|the) deal is (?:eligible|ready) (?:for closing|to close)$/,
  },
  open_requests: {
    sample: "Confirm no open requests remain.",
    request: /^(?:confirm|verify|ensure|check) (?:that )?(?:there are )?no open (?:deal )?requests(?: remain)?(?: for (?:this|the selected) deal)?$/,
  },
  critical_dependencies: {
    sample: "Confirm no critical dependencies remain.",
    request: /^(?:confirm|verify|ensure|check) (?:that )?(?:there are )?no (?:open )?critical (?:deal )?dependencies(?: remain)?(?: for (?:this|the selected) deal)?$/,
  },
} as const;
export type DealMissionCheck = keyof typeof dealChecks;
export function dealMissionGap(text: string, check: DealMissionCheck): string | null {
  const objective = text.trim().toLowerCase().replace(/\s+/g," ").replace(/[.?!]$/,"").replace(/^please /,"");
  if (dealChecks[check].request.test(objective)) return null;
  return "This check can only verify the selected deal condition. Use “" + dealChecks[check].sample +
    "” or describe the other outcome in a message so its evidence can be specified separately.";
}
