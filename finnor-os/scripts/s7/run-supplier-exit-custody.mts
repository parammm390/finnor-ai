/** Negative readback controls against a real disposable S6 authority. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createEconomicLedger } from './ledger-fixture.mjs';
import { discoverEconomicOwnerReference, ownerTransportHash } from '../../packages/governed-execution/src/owner-transport';

const tenantId=randomUUID(),principalId=randomUUID(),issuer=randomUUID();
const viewer={tenantId,principalId,semanticOwner:'S7'};
const posting=ownerTransportHash(randomUUID());
let forge=false,withdraw=false;
const proxy=createServer(async (req,res)=>{
  const id=decodeURIComponent(req.url!.slice('/references/'.length));
  const response=await ledger.readReference(id);
  if(forge)response.body.reference.contentDigest='a'.repeat(64);
  if(withdraw)delete process.env.FINNOR_S6_OWNER_TRANSPORT_CONFIG;
  res.writeHead(response.status,{'content-type':'application/json'});
  res.end(JSON.stringify(response.body));
}).listen(0,'127.0.0.1');
await once(proxy,'listening');
const address=proxy.address();
assert(address&&typeof address!=='string');
const ledger=await createEconomicLedger(tenantId,principalId,randomUUID(),{
  financialPrincipal:issuer,transportEndpoint:'http://127.0.0.1:'+address.port});
try {
  const config=process.env.FINNOR_S6_OWNER_TRANSPORT_CONFIG!;
  const correction=ownerTransportHash(randomUUID());
  const content={independent:true,sourceOrigin:'GENERATED_CHALLENGE',claim:{posting}};
  const ref={owner:'FINANCIAL_SOURCE',id:'finance:'+ownerTransportHash([posting,null]),
    version:'supplier-exit-v1',contentDigest:ownerTransportHash(content)};
  await ledger.publish({...ref,content});
  await ledger.publish({...ref,id:'finance:'+ownerTransportHash([posting,correction]),version:'supplier-exit-v0',content});
  const read=()=>discoverEconomicOwnerReference(viewer,posting,null,issuer,ledger.rights);
  assert.deepEqual(await read(),ref);
  assert.equal(await discoverEconomicOwnerReference(viewer,posting,null,randomUUID(),ledger.rights),null);
  assert.equal(await discoverEconomicOwnerReference(viewer,posting,null,issuer,'withdrawn'),null);
  assert.equal(await discoverEconomicOwnerReference(viewer,posting,correction,issuer,ledger.rights),null);
  assert.equal(await discoverEconomicOwnerReference(viewer,posting,ownerTransportHash(randomUUID()),issuer,ledger.rights),null);
  forge=true;
  assert.equal(await read(),null);
  forge=false;
  withdraw=true;
  assert.equal(await read(),null);
  withdraw=false;
  process.env.FINNOR_S6_OWNER_TRANSPORT_CONFIG=config;
  assert.deepEqual(await read(),ref);
  console.log('2 matched, 6 refused: principal, rights, version, absent, digest, withdrawn policy at use');
} finally {
  proxy.close();
  await ledger.stop();
}
