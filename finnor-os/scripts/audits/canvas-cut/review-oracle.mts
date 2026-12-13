/** Test-only observer for a single-source, single-run committee. Fails on
 * unsupported populations. No import of the presenter, cut or IC library. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Client } from 'pg';

function digest(input: unknown) {
  const sorted = JSON.stringify(input, (_, v) => !v || Array.isArray(v) || typeof v !== 'object' ? v :
    Object.fromEntries(Object.keys(v).sort((a,b) => a.localeCompare(b)).map(key => [key,v[key]])));
  return 'sha256:'+createHash('sha256').update(sorted).digest('hex');
}

type Fixture={tenantId:string;ownerId:string;workId:string;icCaseId:string;dealId:string;investmentCaseId:string};
export async function facts(db:Client, fixture:Fixture, checkedAt:string) {
  const {tenantId,ownerId,workId,icCaseId,dealId,investmentCaseId}=fixture;
  // The original opened receipt pins all constant sections. Reconstruct the
  // sections this workload changes directly from source, head and rec rows.
  const {rows}=await db.query(`
    SELECT c.version,c.state,c.voting_basis_version,dr.actual_result AS opened,to_jsonb(r) AS rec,
      to_jsonb(l) AS link, h.version_id, ir.node, current_cell.replacement, d.byte_sha256, v.byte_sha256 AS current_sha,
      u.id AS run,u.validity,u.world_at,u.result->'checks' AS checks,w.updated_at,
      ARRAY(SELECT to_jsonb(seat) FROM finnor_os.pe_ic_committee_membership_versions seat
        JOIN finnor_os.users person ON person.id=seat.employee_id AND person.tenant_id=seat.tenant_id
        WHERE seat.tenant_id=c.tenant_id AND seat.committee_config_version_id=c.committee_config_version_id
          AND person.status='active' AND seat.voting_eligible AND seat.effective_from<=$5
          AND (seat.effective_until IS NULL OR seat.effective_until>$5) ORDER BY seat.employee_id) AS roster,
      EXISTS(SELECT 1 FROM finnor_os.pe_ic_committee_membership_versions m
        JOIN finnor_os.users a ON a.id=m.employee_id AND a.tenant_id=m.tenant_id
        WHERE m.tenant_id=c.tenant_id AND m.committee_config_version_id=c.committee_config_version_id
          AND a.id=$3 AND a.status='active' AND m.voting_eligible AND m.effective_from<=$5
          AND (m.effective_until IS NULL OR m.effective_until>$5)) AS member,
      ARRAY(SELECT to_jsonb(b) FROM finnor_os.pe_ic_votes b WHERE b.tenant_id=c.tenant_id AND b.ic_case_id=c.id ORDER BY b.id) AS votes,
      (SELECT count(*) FROM finnor_os.pe_ic_conditions k WHERE k.tenant_id=c.tenant_id AND k.ic_case_id=c.id AND k.required AND k.state='PENDING') AS duties,
      (SELECT count(*) FROM finnor_os.standing_settlement_commitments t WHERE t.tenant_id=c.tenant_id AND t.work_id=$4 AND t.settled_at IS NULL) AS due,
      (SELECT count(*) FROM finnor_os.underwriting_runs x WHERE x.tenant_id=u.tenant_id AND x.model_version_id=u.model_version_id
        AND x.id<>u.id AND x.world_at=u.world_at AND x.status='SUCCEEDED' AND EXISTS(
          SELECT FROM jsonb_array_elements(x.result->'checks') j WHERE j->>'severity'='error' AND j->>'passed'='false')) AS failures,
      clock_timestamp() AS until
    FROM finnor_os.pe_ic_cases c
    JOIN finnor_os.decision_receipts dr ON dr.tenant_id=c.tenant_id AND dr.id=c.voting_open_receipt_id
    JOIN finnor_os.pe_ic_recommendations r ON r.tenant_id=c.tenant_id AND r.id=c.current_recommendation_id
    JOIN finnor_os.pe_ic_source_links l ON l.tenant_id=c.tenant_id AND l.owner_id=r.id AND l.owner_kind='RECOMMENDATION'
    JOIN finnor_os.document_versions d ON d.tenant_id=l.tenant_id AND d.document_id=l.document_id AND d.id=l.document_version_id
    JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.document_id AND h.head_key='default' AND h.kind='current'
    JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.id=h.version_id
    JOIN finnor_os.artifact_ir_snapshots s ON s.version_id=d.id
    CROSS JOIN LATERAL jsonb_array_elements(s.ir->'nodes') AS ir(node)
    JOIN finnor_os.artifact_ir_snapshots latest ON latest.version_id=h.version_id
    CROSS JOIN LATERAL jsonb_array_elements(latest.ir->'nodes') AS current_cell(replacement)
    JOIN finnor_os.underwriting_runs u ON u.tenant_id=c.tenant_id AND u.id=c.primary_underwriting_run_id
    JOIN finnor_os.works w ON w.tenant_id=c.tenant_id AND w.id=$4
    WHERE c.tenant_id=$1 AND c.id=$2 AND ir.node->>'id'=l.anchor_id AND current_cell.replacement->>'id'=l.anchor_id`,[tenantId,icCaseId,ownerId,workId,checkedAt]);
  assert.equal(rows.length,1);
  const o=rows[0]!;
  assert.equal(o.link.anchor_hash,o.node.hash);
  assert.equal(o.link.source_kind,'ARTIFACT_ANCHOR');
  assert.equal(o.link.expires_at,null);
  assert.equal(o.validity,'VALID');
  assert.equal(o.failures,'0');assert.equal(o.duties,'0');assert.equal(o.due,'0');
  assert(Date.parse(checkedAt)<=o.until.getTime());
  const stale=o.link.document_version_id!==o.version_id;
  const base=o.opened.packetSectionHashes;
  const links=await db.query(`
    SELECT to_jsonb(x) AS manifest, e.content_hash FROM finnor_os.pe_ic_questions q
    JOIN finnor_os.pe_ic_source_links x ON x.tenant_id=q.tenant_id AND x.owner_id=q.id AND x.owner_kind='QUESTION'
    JOIN finnor_os.evidence_source_versions e ON e.id=x.evidence_version_id
    WHERE q.tenant_id=$1 AND q.ic_case_id=$2 AND q.state='RESOLVED'
      AND NOT EXISTS (SELECT FROM finnor_os.evidence_source_versions y WHERE y.source_id=e.source_id AND y.version_number>e.version_number)`,
    [tenantId,icCaseId]);
  assert.equal(links.rowCount,1);
  const sources=[{manifest:o.link,content_hash:null,evidence_available:false,evidence_superseded:false,
    artifact_head:o.version_id,world_hash:null,source_expired:null},
    {...links.rows[0],evidence_available:true,evidence_superseded:false,artifact_head:null,world_hash:null,source_expired:null}]
    .sort((a,b)=>a.manifest.id.localeCompare(b.manifest.id));
  const sections={...base,eligibleSigners:digest(o.roster),recommendation:digest(o.rec),sources:digest(sources),
    eligibility:digest(stale?['SOURCE_NOT_CURRENT:'+o.link.id]:[])};
  const packet=digest({schema:'pe-ic-packet.v1',tenantId,caseId:icCaseId,dealId,investmentCaseId,sectionHashes:sections});
  const changes=['eligibleSigners','recommendation','sources','eligibility'].filter(k=>sections[k]!==base[k]);
  const changed=packet!==o.opened.packetRevisionId;
  const voting=o.state==='VOTING',ready=o.state==='READY_FOR_REVIEW',next=o.state==='READY_FOR_VOTE';
  assert(voting||ready||next);
  const votes=o.votes as Record<string,string>[];
  const voted=votes.some(v=>v.employee_id===ownerId && v.packet_revision_id===packet);
  const controls={beginPreparation:false,readyForReview:next||voting&&changed,createQuestion:ready,
    createRecommendation:true,markReadyForVote:ready&&!stale,openVoting:next&&!stale,
    recordVote:voting&&!changed&&o.member&&!voted,recordDissent:voting&&voted,
    prepareDecisionProposal:voting&&!changed,closeVoting:false,finalizeDecision:false};
  const labels=['mark ready for review','create question','create a recommendation','mark ready for vote',
    'open voting','record a vote','record dissent','prepare a decision proposal'];
  const permitted=labels.filter((_,i)=>Object.values(controls)[i+1]);
  return {o,controls,changes,changed,stale,packet,votes,workId,ownerId,actions:'You may '+new Intl.ListFormat('en').format(permitted)+'.'};
}
type Observed=Awaited<ReturnType<typeof facts>>;
export interface Surface {
  version:string; title:string; lead:string; facts:string[]; detail:string; timeline:string; controls:string[];
  checks:string[]; basis:string[]; confirm:boolean; submit:boolean; cancel:boolean; choice:boolean; options:string[];
  blocks:string[]; round:string; run:string; basisStatus:string; confirmation:boolean; dialog:boolean; close:boolean;
  citation:Array<{label:string; values:string[]; hashes:string[]; identity:string}>;
  at:string; reviewButton:boolean; editing:boolean; partial:boolean;
}

export function compareSurface(f:Surface,truth:Observed,held:boolean,selected:boolean,busy:boolean,confirming:boolean,committeeOnly=false) {
  const {o,stale,changes,changed,controls,packet,votes,ownerId}=truth;
  const paused=held||f.partial;
  const writable=controls.recordVote&&!paused;
  const renewal=o.state==='VOTING'&&changed&&!paused;
  assert.equal(f.version,String(o.version));
  assert.equal(f.title,paused?'Inspection only':writable?'Review your vote':renewal?'Renew committee review':
    controls.openVoting?'Open a fresh vote':controls.markReadyForVote?'Check the revised packet':controls.recordDissent?'Record dissent':'Inspect committee record');
  assert(f.lead.includes(o.rec.outcome.toLowerCase().replaceAll('_',' '))&&f.lead.endsWith(o.rec.rationale));
  assert.equal(f.lead.startsWith('Earlier recommendation'),stale);
  assert.deepEqual(f.facts,[
    stale?'source not current · voting packet changed renew review':changed&&o.state==='VOTING'?'voting packet changed renew review':'No committee blocker reported. Execution rights must be verified separately.',
    (changes.length?changes.map(x=>x==='eligibleSigners'?'eligible signers':x).join(' · '):'No reported packet difference.')+(stale?'Cited …'+o.link.document_version_id.slice(-8)+' → latest …'+o.version_id.slice(-8):''),
    paused?'No current action verified for you.':truth.actions,
    'No binding date supplied.No verified lead time for a safe start.',
    'No comparable failed check verified.',
    changed&&votes.length?'Earlier votes stay on the previous packet and will not count in the next round.':'No displaced commitment is identified by this record.',
  ]);
  assert.deepEqual(f.controls,paused?['Committee record']:[(stale?'Open earlier citation · ':'Open citation · ')+o.node.id+
    (stale?' · Compare versions':''),renewal?'Open review controls':'Committee record']);
  assert.deepEqual(f.checks,paused?[]:o.checks.map((r:{passed:boolean;message:string})=>(r.passed?'Pass':'Failed')+' · '+r.message));
  const fmt=(t:string)=>new Date(t).toISOString().slice(0,19).replace('T',' ')+' UTC';
  if(!paused) {
    if(committeeOnly)assert(!f.timeline.includes(truth.workId));
    for(const key of [...(committeeOnly?[]:[truth.workId,fmt(o.updated_at)]),packet,'revision '+o.version,fmt(f.at)])assert(f.timeline.includes(key),key);
    if(stale)assert(f.timeline.includes(o.link.document_version_id+' → replacement '+o.version_id));
  } else assert(!f.timeline);
  for(const v of votes) {
    const old=v.packet_revision_id!==packet;
    const actor=v.employee_id===ownerId?'You':v.employee_id;
    assert(f.detail.includes(v.choice+' · '+actor+(old?'Historical vote':'Reviewed packet')+' · basis '+v.voting_basis_version+
      v.packet_revision_id+'Memo '+v.memo_id+' · run '+v.underwriting_run_id+fmt(v.recorded_at!)));
    if(!paused) assert(f.timeline.includes('Recommendation '+v.recommendation_id+' · packet '+v.packet_revision_id));
  }
  assert.equal((f.detail.match(/ · basis /g)??[]).length,votes.length);
  assert.deepEqual(f.basis,controls.recordVote?[o.rec.outcome.replaceAll('_',' ')+' · '+o.rec.id,o.rec.rationale,
    o.rec.memo_id,o.run,'Version '+o.voting_basis_version]:[]);
  if(f.options.length) assert.deepEqual(f.options,['','APPROVE','REJECT','ABSTAIN','DEFER']);
  if(writable&&!busy) assert(f.editing&&f.choice&&f.options.length===5);
  assert.equal(f.reviewButton,Boolean(writable&&selected&&!confirming&&!busy));
  assert.equal(f.submit,Boolean(writable&&confirming&&f.confirm&&!busy));
  assert.equal(f.cancel,Boolean(writable&&confirming&&!busy));
  if(confirming) assert(writable);
  assert.equal(f.round,(changed?'PACKET CHANGED':'COMMITTEE REVIEW')+' · '+fmt(f.at));
  assert.equal(f.run,paused?'':'Reviewed run · valid · '+fmt(o.world_at));
  assert.equal(f.basisStatus,writable?'Eligible basis':'Unavailable');
  assert.equal(f.confirmation,confirming);
  const blockers=[];
  if (o.state!=='VOTING') blockers.push('STATE:'+o.state.replaceAll('_',' '));
  else if (controls.recordDissent) blockers.push('ACTOR ALREADY VOTED');
  if (stale) blockers.push('The cited version is no longer current. Document ID'+o.link.id);
  if (changed) blockers.push('The packet changed. Renew the review before voting.');
  if (!controls.recordVote) blockers.push('Voting is unavailable for this packet.');
  assert.deepEqual(f.blocks,blockers);
  assert.equal(f.close,f.dialog);
  for(const item of f.citation) {
    assert(f.dialog);
    const newer=item.label==='Replacement at review';
    if(newer)assert(stale);
    else assert.equal(item.label,stale?'Earlier citation':'Current at review');
    const node=newer?o.replacement:o.node;
    assert.deepEqual(item.values,[String(node.data.value)]);
    assert.deepEqual(item.hashes,[newer?o.version_id:o.link.document_version_id,newer?o.current_sha:o.byte_sha256,node.hash]);
    assert.equal(item.identity,node.part+' · '+node.id);
  }
}
