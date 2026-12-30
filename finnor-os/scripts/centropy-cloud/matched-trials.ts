import { z } from "zod";

const key=z.string().trim().min(1).max(150);
const money=z.string().regex(/^(?:0|[1-9]\d{0,37})$/);
const arm=z.strictObject({
  caseId:key, preconditionsDigest:z.string().regex(/^sha256:[0-9a-f]{64}$/),
  // Total receipt-based loss for the decision window. Costs are disjoint.
  lostContributionMicros:money, executionMicros:money, recurringMicros:money,
  verifiedBy:key, receipt:key, outcome:z.enum(["completed","refused","expired","failed","reversed"]),
});
const experiment=z.strictObject({
  unit:z.string().regex(/^[A-Z]{3}$/),window:key,eligibleCases:z.array(key).min(1).max(10000),
  changes:z.array(z.strictObject({
    id:key, builder:key, effortMinutes:z.number().int().positive(), oneTimeCostMicros:money,
    pairs:z.array(z.strictObject({with:arm,without:arm})).min(1).max(10000),
  })).min(1).max(100),
});
type Arm=z.infer<typeof arm>;
const loss=(a:Arm)=>BigInt(a.lostContributionMicros)+BigInt(a.executionMicros)+BigInt(a.recurringMicros);

/** Descriptive ablation over a fixed population, never an attribution
 * certificate. No incomplete observations, silently lost failures, or
 * conversion from tokens/latency to cash. Signed receipt checks are upstream. */
export function rankMatchedTrials(input:unknown) {
  const v=experiment.parse(input);
  if (new Set(v.eligibleCases).size!==v.eligibleCases.length || new Set(v.changes.map(x=>x.id)).size!==v.changes.length)
    throw Error("DUPLICATE_TRIAL");
  const matching=new Map<string,string>();
  const scores=v.changes.map(x=>{
    const pending=new Set(v.eligibleCases), receipts=new Set<string>();
    let net=-BigInt(x.oneTimeCostMicros);
    let harms=0;
    for (const {with:enabled,without:disabled} of x.pairs) {
      if (!pending.delete(enabled.caseId) || enabled.caseId!==disabled.caseId ||
        enabled.preconditionsDigest!==disabled.preconditionsDigest ||
        (matching.has(enabled.caseId) && matching.get(enabled.caseId)!==enabled.preconditionsDigest))
        throw Error("UNMATCHED_CASE");
      matching.set(enabled.caseId,enabled.preconditionsDigest);
      for (const result of [enabled,disabled]) {
        if (result.verifiedBy===x.builder || receipts.has(result.receipt)) throw Error("NON_INDEPENDENT_RECEIPT");
        receipts.add(result.receipt);
      }
      const gain=loss(disabled)-loss(enabled);
      net+=gain;
      if (gain<0n) harms++;
    }
    if (pending.size) throw Error("INCOMPLETE_POPULATION");
    return {id:x.id,net,effortMinutes:x.effortMinutes,harms};
  });
  scores.sort((a,b)=>{
    const d=b.net*BigInt(a.effortMinutes)-a.net*BigInt(b.effortMinutes);
    return d>0n?1:d<0n?-1:a.id<b.id?-1:1;
  });
  return {window:v.window,unit:v.unit,caseCount:v.eligibleCases.length,qualification:"MATCHED_REPLAY_ONLY",
    changes:scores.map(({net,...rest})=>({...rest,netMicros:net.toString(),positive:net>0n}))};
}
