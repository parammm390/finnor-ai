import { strict as assert } from "node:assert"
import { test } from "node:test"
import { frozen, qualifyCuts } from "./observe-v5-comparison.mjs"
import { expectedRelease } from "./release-policy.mjs"

const refs=frozen.integrated+"\trefs/heads/main\n"+frozen.candidate313+"\trefs/pull/313/head\n"
function observations() {
  const meta=expectedRelease(frozen.served)
  const reply=body=>({status:200,body,cacheAge:null})
  return {frontend:reply({...meta,traceable:true,service:"finnor-frontend"}),
    api:reply({ok:true,release:frozen.served,provenance:{...meta,traceable:true,service:"finnor-api"}}),
    realtime:reply({ok:true,realtime:true,capabilities:["jobs","realtime","sse"],
      release:{...meta,traceable:true,service:"finnor-worker"}})}
}
test("a matched public cut is never protected delivery admission",()=>{
  const cut=qualifyCuts(refs,observations())
  assert.equal(cut.matched,true); assert.equal(cut.protectedDelivery,"UNVERIFIED")
})
test("fail closed on one different SHA, stale reply, failed health or advanced PR",()=>{
  for (const mutate of [s=>{s.realtime.body.release.commitSha=frozen.integrated},s=>{s.frontend.cacheAge="3"},
    s=>{s.api.status=500},s=>{s.api.body.ok=false},s=>{delete s.api}]) {
    const s=observations(); mutate(s); assert.equal(qualifyCuts(refs,s).matched,false)
  }
  assert.equal(qualifyCuts(refs.replace(frozen.candidate313,frozen.integrated),observations()).matched,false)
})
