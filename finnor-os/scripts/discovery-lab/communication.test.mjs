import { test } from "node:test";
import assert from "node:assert/strict";
import { markets, trial, summarize } from "./communication.mjs";

test("peer access is restricted to sourced messages and the manager quote stays fixed", async () => {
  const seen = [];
  const r = await trial({sales:[30,22,10],cost:[35,9,25]}, async (role,prompt,choices) => {
    seen.push({role,prompt,choices});
    return {role,prompt,choice: "ABAABABBBD"[seen.length-1],inputTokens:8,outputTokens:1};
  });
  assert.equal(seen.length,10);
  assert.deepEqual(r.profit,[-5,13,-15,0]);
  assert.equal(r.arms.peer.length,6);
  for (let i=0;i<3;i++) assert.equal(r.arms.peer[i], r.arms.manager[i]);
  for (const index of [3,4,6,7]) assert.match(seen[index].prompt,/Manager checked A profit=-5/);
  assert.doesNotMatch(seen[3].prompt,/Peer reports|B=9/);
  assert.doesNotMatch(seen[4].prompt,/Peer reports|A=30/);
  assert.match(seen[6].prompt,/Peer reports B cost=9/);
  assert.match(seen[7].prompt,/Peer reports A sales=30/);
  const t = summarize([r]);
  assert.deepEqual(t.paired,{peerBetter:1,managerBetter:0,tied:0,changedWorkerChoices:1});
  assert.equal(t.manager.losses,1);
  assert.equal(t.solo.regret,13);
  assert.equal(t.peer.regret,0);
  assert.equal(t.peer.calls,6);
});
test("abstention scores zero and ties count, invalid markets do not", async () => {
  const day = {sales:[8,4,6],cost:[9,9,9]};
  const row = await trial(day, async (role,prompt,choices) =>
    ({choice:choices.at(-1),inputTokens:1,outputTokens:1}),true);
  assert.equal(summarize([row]).peer.optimal,1);
  assert.equal(summarize([row]).paired.tied,1);
  await assert.rejects(trial(day,async()=>({choice:"D"})), /Invalid choice/);
  assert.deepEqual(markets(42,5),markets(42,10).slice(0,5));
});
