// Exercise the actual client component in Chromium using the root React runtime.
import {build} from "esbuild";
import {chromium} from "playwright";
import {fileURLToPath} from "node:url";
import assert from "node:assert/strict";

const root=fileURLToPath(new URL("../../../../",import.meta.url));
const result=await build({
  stdin:{contents:`import {createRoot} from "react-dom/client";
    import {OfferBuilder} from "./src/components/centropy/thread/OfferBuilder";
    const app=createRoot(document.getElementById("root"));
    window.swapWork=(work)=>app.render(<OfferBuilder key={work}/>);
    window.swapWork("first");`, resolveDir:root,loader:"tsx"},
  write:false,bundle:true,platform:"browser",jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'},
});
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
try{
  const page=await browser.newPage({offline:true,viewport:{width:360,height:780}});
  const errors=[];
  page.on("request",r=>errors.push(r.url()));
  page.on("pageerror",e=>errors.push(e.message));
  page.setDefaultTimeout(6000);
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({content:result.outputFiles[0].text});
  await page.locator("summary").first().click();
  await page.getByText("Try five public purchases").click();
  await page.getByText("Unverified offer").waitFor();
  assert.match(await page.locator("body").innerText(),/tree · operation \+ maintenance/);
  await page.locator("select").first().selectOption("3");
  await page.getByText("No combination",{exact:false}).waitFor();
  await page.locator("textarea").fill("Bad row");
  await page.getByText("Find offers").click();
  await page.getByRole("alert").waitFor();
  await page.locator("select").first().selectOption("2");
  await page.locator("textarea").fill(["Alpha | Lift maintenance","Beta | Lift repairs","Gamma | Lift supply","Delta | Lift purchase"].join("\n"));
  await page.getByText("Find offers").click();
  await page.getByText("Unverified offer").waitFor();
  assert.match(await page.locator("body").innerText(),/lift · supply \+ maintenance/);
  await page.locator("textarea").fill("A changed source");
  await page.getByText("Unverified offer").waitFor({state:"detached"});
  await page.evaluate(()=>window.swapWork("second"));
  await page.getByText("Try five public purchases").waitFor({state:"attached"});
  assert.equal(await page.locator("textarea").inputValue(),"");
  assert.deepEqual(errors,[]);
  console.log("Native owner component passed. Public sample, threshold, validation, edited sources, work isolation and no requests.");
}finally{await browser.close()}
