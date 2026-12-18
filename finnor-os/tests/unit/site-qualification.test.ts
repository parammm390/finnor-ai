import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { classifySiteRecord, fiscalPeriod, qualifyDowngrade, readClosingSource, siteDigest, type Site } from "../../packages/capability-evolution/src/site-qualification";

it("requires a fresh grant and final statement on the restored fiscal calendar", () => {
  const site: Site = { tenant: randomUUID(), connector: "fixture-statement", account: "closing",
    currency: "INR", template: "b".repeat(64), fiscalStartMonth: 4, purpose: "closing",
    reader: 2, grantRevision: 3, finality: "settled-statement" };
  const scopes = ["pe:deals:read", "pe:closing:read"];
  const line = { tenant: site.tenant, account: site.account, grantRevision: 3, purpose: "closing",
    currency: "INR", statementId: "final", valueDate: "2026-03-31", cleared: true, reversible: false,
    credit: "90071992547409.93" };
  expect(readClosingSource(site, scopes, line)).toEqual({
    reference: "final", minor: "9007199254740993", period: { year: 2025, period: 12 },
  });
  for (const delta of [{ grantRevision: 1 }, { grantRevision: 2 }, { tenant: randomUUID() },
    { account: "other" }, { reversible: true }, { cleared: false }, { credit: "1.005" }, { currency: "USD" }])
    expect(readClosingSource(site, scopes, { ...line, ...delta })).toBeNull();
  expect(readClosingSource(site, scopes.slice(1), line)).toBeNull();
});

describe("restored exposure on the original connector",()=>{
  for (const finality of ["terminal-read","settled-statement"] as const) {
    it("retains the original identity and evidence requirements for "+finality,()=>{
      const {privateKey,publicKey}=generateKeyPairSync("ed25519");
      const pin=publicKey.export({type:"spki",format:"der"}).toString("base64");
      const site:Site={tenant:randomUUID(),connector:"source",account:"counterparty",currency:"USD",
        template:"a".repeat(64),fiscalStartMonth:4,purpose:"read",grantRevision:2,reader:2,finality};
      const line={work:randomUUID(),effect:randomUUID(),operation:randomUUID(),invocation:randomUUID(),owner:randomUUID(),
        material:"b".repeat(64),reservation:"allocation-reservation:"+"c".repeat(64),deadline:"2026-01-01T00:00:00.123456Z"};
      const archive={version:1 as const,generation:2,site,duties:[{...line,tenant:site.tenant,state:"UNKNOWN_OUTCOME"}]};
      const prior={...site,reader:1,grantRevision:3,account:"other"};
      const restored=qualifyDowngrade(archive,JSON.parse(JSON.stringify(archive)),prior,3);
      const duty=restored.retain[0]!;
      expect(restored.admission).toBe("FENCED");
      const header={binding:siteDigest(site),account:site.account,currency:site.currency,tenant:site.tenant,finality};
      const day="2026-01-01";
      const create=(changes:Record<string,unknown>={},extra:Record<string,unknown>={})=>{
        const result={...line,status:"accepted",excludesLaterExecution:false,...changes};
        const body={...header,...(finality==="terminal-read"?{result}:{settled:true,day,period:fiscalPeriod(site,day),entries:[result]}),...extra};
        const signature=sign(null,Buffer.from(JSON.stringify(["site-observation-v1",body])),privateKey).toString("base64");
        return {body,signature};
      };
      const inspect=(packet:ReturnType<typeof create>)=>classifySiteRecord(site,duty,true,pin,packet);
      expect(inspect(create())).toBe("CONSUMED");
      expect(inspect(create({status:"conflict"}))).toBe("DISPUTED");
      expect(inspect(create({status:"rejected"}))).toBe("HOLD");
      expect(inspect(create({status:"rejected",excludesLaterExecution:true}))).toBe("FINAL_REFUSAL");
      expect(inspect({...create(),signature:""})).toBe("HOLD");
      expect(classifySiteRecord(prior,duty,true,pin,create())).toBe("HOLD");
      expect(classifySiteRecord(site,duty,false,pin,create())).toBe("HOLD");
      for(const k of ["work","effect","operation","invocation","owner"]) expect(inspect(create({[k]:randomUUID()}))).toBe("HOLD");
      for(const delta of [{deadline:"2026-01-01T00:00:00.123457Z"},{material:"c".repeat(64)},{reservation:"other"}])
        expect(inspect(create(delta))).toBe("HOLD");
      if(finality==="settled-statement"){
        const packet=create();
        expect(inspect(create({},{settled:false}))).toBe("HOLD");
        expect(inspect(create({},{period:{year:2026,period:1}}))).toBe("HOLD");
        if ("entries" in packet.body) expect(inspect(create({},{entries:[...packet.body.entries,...packet.body.entries]}))).toBe("HOLD");
      }
    });
  }
});
