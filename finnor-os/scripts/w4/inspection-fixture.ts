import { randomInt } from "node:crypto";
import { hash, type GrowthScope } from "../../packages/private-equity/src/demand-to-business/contracts";

// Independently generated operator records. The desks arrive unordered.
// The operator has never seen the buyer's input or expected output.
export function archivedJobs(buyer: string) {
  const jobs = [
    ["dispatch", "da_0012", "0012.DA"], ["dispatch", "zx_0241", "0241.ZX"], ["dispatch", "ia_0005", "0005.IA"],
    ["intake", "ma/0061", "0061:MA"], ["intake", "pa/2500", "2500:PA"], ["intake", "fi/0088", "0088:FI"],
    ["audit", "0015:HE", "he_15"], ["audit", "0107:EU", "eu_107"], ["audit", "5040:BO", "bo_5040"],
  ].map(([desk, before, after]) => ({ desk: desk!, before: before!, after: after! }));
  return { license: "DERIVED_OPERATIONS_FOR_ASSIGNED_PARTIES" as const, permittedBuyers: [buyer], jobs };
}

export function inspectionFixture(scope: GrowthScope, buyerId: string, demandId: string) {
  const value = randomInt(10, 100);
  const input = "lt/00" + value, output = value + ".LT";
  return { input, output, exercise: { inputs: ["pt/0020", "lv/0318"], resultDigest: hash(["20.PT", "318.LV"]),
    inspectionDigest: hash({ scope, buyerId, demandId, input, output }) } };
}
