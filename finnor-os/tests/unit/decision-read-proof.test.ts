import { launchTestChromium } from "../launch-test-chromium";
import { expect, it, vi, describe, afterEach, beforeAll, afterAll } from "vitest";
import { visibleRecords, targetImage } from "../../packages/computer/src/visible-records";
import { verifiedRead } from "../../packages/computer/src/read-proof";
import { LLMComputerDecisionEngine } from "../../apps/worker/src/handlers/run-computer-task";
import type { ComputerDecisionContext } from "@finnor/computer/contracts";
import type { LLMProvider } from "@finnor/tools";

const route = vi.hoisted(() => ({ model: undefined as LLMProvider | undefined }));
vi.mock("@finnor/tools", () => ({ resolveProviderForPurpose: () => route.model }));
const observation = {url:"https://test.invalid/records",title:"Order WS-48",text:"WS-48 ETA 15 July",elements:[],openPageUrls:[]};
const ctx:ComputerDecisionContext = {
  observation,stepNumber:2,effectStatus:"none",task:{application:"supplier_portal",authProfileRef:"read-only",
    task:"Find ETA for WS-48", target:{identifier:"WS-48",kind:"order"},mode:"READ_ONLY",successCriteria:["ETA observed"]},
};
const engine = () => new LLMComputerDecisionEngine({tenantId:"test",actionId:"test",traceId:"test"});
afterEach(() => { vi.unstubAllEnvs(); route.model = undefined; });
describe("evidence-bound computer read", () => {
  it.each(["2026-02-29","31 April","February 30, 2026","unavailable","pending","15 July or 16 July"])("rejects %s", value => {
    const text = "WS-48 ETA " + value;
    expect(verifiedRead({...observation,text},"WS-48","delivery date",text,{answer:value})).toBeNull();
  });
  it.each(["2028-02-29","15 July","August 30, 2026"])("accepts the exact typed date %s", value => {
    const text = "Order WS-48. ETA " + value;
    expect(verifiedRead({...observation,text},"WS-48","ETA",text,{eta:value})).toMatchObject({order:"WS-48",eta:value});
    expect(verifiedRead({...observation,text},"WS-48","ETA",text,{answer:text})).toBeNull();
    expect(verifiedRead({...observation,text,truncated:true},"WS-48","ETA",text,{eta:value})).toBeNull();
  });
  it("never silently routes a crop to a text provider", async () => {
    const complete = vi.fn();
    route.model = {name:"text",complete};
    expect(await engine().decide({...ctx,observation:{...observation,targetPng:Uint8Array.of(1)}}))
      .toMatchObject({kind:"block",code:"vision_route_unavailable"});
    expect(complete).not.toHaveBeenCalled();
  });
  it("retains the proposed field even with distracting text",async () => {
    route.model = {name:"text",complete:async () => JSON.stringify({kind:"complete",summary:"ETA",result:{eta:"15 July"},evidenceText:"ETA 15 July"})};
    const decision = await engine().decide({...ctx,observation:{...observation,text:observation.text+"\nWS-51 ETA 17 July"}});
    expect(decision).toMatchObject({kind:"complete",result:{eta:"15 July"},evidenceText:"ETA 15 July"});
    expect(JSON.stringify(decision)).not.toContain("WS-51");
  });
  describe("Chromium record capture", () => {
    let browser: Awaited<ReturnType<typeof launchTestChromium>>;
    beforeAll(async () => { browser = await launchTestChromium(); }, 30000);
    afterAll(async () => { await browser?.close(); });
    it("seeks past 4k, separates visible rows, and sends one bounded target image outside prompt text", async () => {
      const page = await browser.newPage({viewport:{width:700,height:500}});
      await page.setContent('<div style="height:22px;overflow:hidden">'+"long ".repeat(2000)+'</div><input value="private"><p hidden>WS-48 ETA yesterday</p><table><tr><td>WS-99</td><td>ETA 17 July</td></tr><tr><td>WS-48</td><td>ETA 15 July</td></tr></table>');
      const visible = await visibleRecords(page,"WS-48");
      expect(visible).toEqual({text:"WS-48 ETA 15 July",truncated:false});
      await page.locator("tr:first-child").evaluate(n => (n as HTMLElement).style.display = "none");
      const png = await targetImage(page,"WS-48",visible.text);
      expect(png?.length).toBeGreaterThan(50);
      vi.stubEnv("AWS_BEDROCK_AUTH_MODE","iam");
      vi.stubEnv("FINNOR_COMPUTER_VISION_MODEL","test-vision");
      const complete = vi.fn<LLMProvider["complete"]>().mockResolvedValue(JSON.stringify({kind:"complete",summary:"record",result:"15 July",evidenceText:visible.text}));
      route.model = {name:"test",qualificationIdentity:{name:"test",transport:"bedrock-converse",region:"test",model:"test-vision"},complete};
      const answer = await engine().decide({...ctx,observation:{...observation,...visible,targetPng:png}});
      expect(answer).toMatchObject({kind:"complete",result:{answer:"15 July"}});
      expect(complete.mock.calls[0]![0].computerTargetPng).toBe(png);
      expect(complete.mock.calls[0]![0].user).not.toMatch(/targetPng|private|WS-99/);
      await page.setContent("<p>WS-48 ETA 15 July<input></p>");
      expect(await targetImage(page,"WS-48",visible.text)).toBeUndefined();
    },20000);
  });
});
