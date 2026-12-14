import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalJson, epistemicHash } from "../../packages/epistemic-runtime/src/source-precedence";
import type { ExperimentRef } from "@finnor/shared-types";
import type { ReviewedRebateBasis } from "../../packages/private-equity/src/reviewed-rebate-basis";

/** Independent test roles, generated for one isolated loopback fixture.
 * No grant, secret key or system of record outside the fixture. */
export function disposablePortfolio(input: {
  vote: Omit<ReviewedRebateBasis, "icCaseId"|"packetRevisionId"|"decisionId">;
  tenantId: string; actorId: string; entityId: string; cashRef: ExperimentRef;
  rights: string; runId: string; inputHash: string; resultHash: string; start: number;
}) {
  const { vote, actorId, start } = input, deadline = Date.parse(vote.originalDeadlineAt);
  const dates = Array.from({length:5},(_,i)=>start + 60000*i);
  const until = start + 300000;
  const terms = [
    ["both","both","60","0","NONE"],
    ["route","one","44","0","NONE"],
    ["fixed","one","39","6","FIXED"],
    ["conditional","one","39","6","ONLY_AGAINST_IRREVOCABLE_COLLECTION"],
  ].map(([id,routes,upfront,deferred,obligation]) => ({id,routes,upfront,deferred,obligation,
    availableAt:start, bindingUntil:until, enforceable:true, termRef:"term-"+id}));
  const nominations = ["AAAAAAA","BBBBBBB"].flatMap(pattern=>[pattern,...Array.from({length:7},(_,i)=>
    pattern.slice(0,i)+(pattern[0]==="A"?"B":"A")+pattern.slice(i+1))]);
  const cut = {
    schema:"finnor.disposable.supplier-portfolio.v1", purpose:"DISPOSABLE_PORTFOLIO_REBATE",
    slotRef:vote.resourceRef, cashRef:input.cashRef, reviewId:vote.reviewId, runId:input.runId,
    loopId:vote.objectiveLoopId, documentId:vote.documentId, versionId:vote.versionId, dealId:vote.dealId,
    sourceHash:vote.sourceByteSha256, resultHash:input.resultHash,
    collectionRight:epistemicHash([input.tenantId,vote.dealId,"irrevocable-collection"]), exclusiveUntil:until,
    basis:{tenantId:input.tenantId,principalId:actorId,entityId:input.entityId,workId:vote.workId,
      rights:input.rights,evidence:input.inputHash,revision:"18",originalDeadline:deadline,dates,
      opening:"180",prior:"36",amendment:"3",floor:"100",lossLimit:"39",currency:"USD",collection:"62",offers:terms,
      answer:{ref:"signed-route",recipient:actorId,availableAt:start,expiresAt:deadline,allowed:true,route:"B",fee:"0"}},
    book:{revision:"18",decideAt:start,deliverAt:deadline,deadline,joint:"CARTESIAN",
      programmes:[{id:vote.workId,earlyActor:actorId,deliveryActor:"dispatcher",
        sites:Array.from({length:7},(_,i)=>"plant-"+i),pattern:"AAAAAAA",exceptions:1,nominations,
        delivery:"OBSERVES_OWN_NOMINATION_AND_PLACEMENT",release:{kind:"pattern",recipient:actorId,
          availableAt:start,expiresAt:deadline,disposition:"guaranteed"}}]},
  };
  const keys: Record<string,string> = {}, signatures: Record<string,string> = {};
  for (const role of ["demand","supplier","treasury"]) {
    const {publicKey,privateKey} = generateKeyPairSync("ed25519");
    keys[role] = publicKey.export({type:"spki",format:"der"}).toString("base64url");
    signatures[role] = sign(null,Buffer.from(canonicalJson({role,cut})),privateKey).toString("base64url");
  }
  return { keys, memo:{ cut, signatures, selected:"conditional" } };
}
