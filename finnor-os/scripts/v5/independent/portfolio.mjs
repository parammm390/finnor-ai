// Recompute the disposable portfolio from signed evidence and the fixed offer
// book. This checker intentionally uses no planner or allocation code.
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";

const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort((a,b) => a.localeCompare(b)).map(k => [k,v[k]])) : v);
const hash = value => createHash("sha256").update(canonical(value)).digest("hex");
function signed(key, value, signature) {
  const pub = createPublicKey({key:Buffer.from(key,"base64url"),format:"der",type:"spki"});
  assert.equal(pub.asymmetricKeyType,"ed25519");
  assert.equal(pub.export({format:"der",type:"spki"}).toString("base64url"),key);
  const bytes = Buffer.from(signature,"base64url");
  assert.equal(bytes.length,64);
  assert.equal(bytes.toString("base64url"),signature);
  assert(verify(null,Buffer.from(canonical(value)),pub,bytes));
}

export function verifyPortfolio(d) {
  const {portfolioProof,portfolio,basis:vote} = d.capacity;
  const {cut,signatures,keys,witness,certificate,proposal,refusals} = portfolioProof;
  const {basis,discovery} = cut, {response,payable,answerSignature} = witness;
  assert.deepEqual(refusals, ["demand","supplier","treasury"].map(role=>({role,status:409,code:"STALE_INPUT"})));
  assert.equal(new Set(Object.values(keys)).size,3);
  for(const role of ["demand","supplier","treasury"]) signed(keys[role],{role,cut},signatures[role]);
  signed(keys.demand,{role:"demand",response},answerSignature);
  assert.equal(hash(cut),portfolio.cutDigest);
  assert.equal(hash(proposal),discovery.proposalDigest);
  assert.equal(hash({payable,old:witness.prior,current:witness.revised}),discovery.evidenceDigest);
  assert.equal(hash({response,signature:answerSignature}),basis.answer.ref);
  assert.equal(portfolio.answerRef,basis.answer.ref);
  assert.equal(discovery.questionDigest,response.questionDigest);
  assert.equal(discovery.askedAt,response.askedAt);
  assert.equal(response.availableAt,basis.answer.availableAt);
  assert.equal(response.purpose,"portfolio_rebate");
  assert.equal(response.rights,basis.rights);
  assert.equal(response.deadline,Date.parse(d.clocks.cutoff));
  assert(response.askedAt <= response.availableAt && response.availableAt <= basis.dates[0]
    && basis.dates[0] < response.deadline && response.deadline === basis.answer.expiresAt);
  assert.equal(basis.answer.allowed,true);
  assert([0,1].includes(response.bit));
  assert.equal(basis.answer.route,response.bit ? "B":"A");
  assert.equal(portfolio.route,basis.answer.route);
  assert.deepEqual(response.scope,{workId:d.workId,tenantId:d.tenantId,principalId:basis.principalId,decisionId:cut.runId});
  assert.equal(basis.principalId,d.settlement.originalOwnerId);
  assert.equal(cut.runId,d.capacity.icProof.runId);
  assert.equal(basis.workId,d.workId);
  assert.equal(basis.tenantId,d.tenantId);
  assert.equal(cut.versionId,vote.versionId);
  assert.equal(cut.sourceHash,d.source.sha256);
  assert.equal(cut.documentId,d.source.documentId);
  assert.notEqual(d.prior.versionId,d.source.versionId);
  for (const [src,link,amount] of [[d.prior,payable.previous,"0"],[d.source,payable.current,"3"]]) {
    assert.equal(link.documentId,src.documentId);
    assert.equal(link.versionId,src.versionId);
    assert.equal(link.digest,src.sha256);
    assert.equal(link.amount,amount);
    assert.equal(link.anchor,"cell:2!B4");
  }
  assert.equal(payable.delta,"3");
  assert.equal(proposal.authorityGranted,false);
  assert.equal(proposal.proposal,discovery.boundKey);
  assert.equal(discovery.ownerOfferId,"conditional");
  assert.deepEqual(certificate.ref,d.capacity.certificateRef);
  const {plan,funding} = certificate.check.portfolio;
  assert.deepEqual(plan.portfolio,portfolio);
  assert.equal(plan.dependencies.decisionId,vote.decisionId);
  assert.equal(plan.dependencies.packet,vote.packetRevisionId);
  assert.equal(funding.amount,"39");
  assert.deepEqual(funding.envelope.quantities,["39","0","0","0","0"]);
  assert.deepEqual(certificate.check.envelopes.map(e=>e.quantities),[["1","0"],["39","0","0","0","0"]]);
  assert.equal(plan.assessment.recognitionGranted,false);
  assert.equal(plan.assessment.executionAuthorityGranted,false);
  assert.equal(plan.executionAuthorityGranted,false);
  assert.equal(plan.proof.worst.units,1);
  assert.equal(plan.assessment.selected.id,portfolio.selectedId);
  assert.deepEqual(plan.assessment.selected,plan.assessment.alternatives.find(x=>x.id==="conditional"));
  assert.deepEqual([basis.opening,basis.prior,basis.floor,basis.collection,basis.amendment],["180","36","100","62","3"]);
  const histories=[];
  for (const amendment of [0,3]) {
    const worst=[];
    for (const [id,upfront] of [["both",60],["spot",44],["fixed",39],["conditional",39]]) {
      const alternative=plan.assessment.alternatives.filter(x=>x.id===id);
      assert.equal(alternative.length,1);
      const [a]=alternative;
      assert.equal(a.scenarios.length,3);
      let floor=Infinity;
      for (const [event,payment] of [["early",1],["late",3],["absent",null]]) {
        const scenario=a.scenarios.find(x=>x.event===event);
        assert.equal(scenario.dates.length,5);
        let balance=180-36;
        const balances=[];
        for (let i=0;i<5;i++) {
          const receipt=i===payment ? 62:0;
          const debit=i===0 ? upfront+amendment:0;
          const deferred=(id==="fixed" && i===2)||(id==="conditional" && receipt) ? 6:0;
          balance+=receipt-debit-deferred;
          balances.push(balance);
          floor=Math.min(floor,balance);
          if (amendment===3) assert.deepEqual(scenario.dates[i],{date:basis.dates[i],debit:String(debit),
            margin:String(balance-100),balance:String(balance),receipt:String(receipt),deferred:String(deferred)});
        }
        histories.push({amendment,id,event,balances});
      }
      if(amendment===3) assert.equal(a.worst.balance,String(floor));
      worst.push(floor);
    }
    assert.deepEqual(worst,amendment===0?[84,100,99,105]:[81,97,96,102]);
  }
  return histories;
}

export function verifyHistory(d, world, ui, journal) {
  const entries=world.observations.filter(o=>o.step==="joined-signed-finance-history");
  assert.equal(entries.length,1);
  const {history}=entries[0].value;
  assert.equal(history.originalWorkId,d.workId);
  assert.equal(history.effectId,d.receipt.effectId);
  assert.equal(history.receiptDigest,d.receipt.receiptDigest);
  assert.deepEqual(history.postingRecordRef,d.posting.postingRef);
  assert.deepEqual(history.corrections,[journal.reversal.correction]);
  assert.equal(history.reason,"SUPPLIER_POSTING_RECONCILIATION_REQUIRED");
  assert.equal(history.status,"RECONCILIATION_REQUIRED");
  assert.deepEqual([history.gross,history.recognizedNetProfit,history.incrementalCash,history.executionAuthorityGranted],[null,null,null,false]);
  const {observedAt,...read}=ui.financeHistory;
  assert.deepEqual(read,{workId:d.workId,effectId:d.receipt.effectId,receiptDigest:d.receipt.receiptDigest,
    status:history.status,correctionIds:[journal.reversal.correction.id]});
  assert(Date.parse(observedAt)>=Date.parse(journal.rows[1].committed_at) && Date.parse(observedAt)<=Date.parse(d.clocks.cutoff));
  return Date.parse(observedAt)-Date.parse(d.clocks.cutoff)+28000;
}
