import { chromium } from "playwright";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import assert from "node:assert/strict";

const [file,directory]=process.argv.slice(2);
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
const errors=[];
try{
  const page=await browser.newPage({offline:true});
  page.on("request",r=>errors.push(r.url()));
  page.on("pageerror",e=>errors.push(e.message));
  page.on("console",e=>{if(e.type()==="error")errors.push(e.text())});
  page.setDefaultTimeout(3500);
  await page.setContent(await readFile(file,"utf8"));
  const expect=async(selector,t)=>assert.ok((await page.locator(selector).innerText()).includes(t),selector+" missing "+t);
  const tab=async name=>page.click('[data-page="'+name+'"]');
  const fit=async name=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+" overflows");
  assert.deepEqual(errors,[]);
  for(const width of [1366,390,768,320]){
    await page.setViewportSize({width,height:900});
    await tab("ideas");
    for(let i=0;i<8;i++){
      if(width>720)await page.click('[data-idea="'+i+'"]');
      else await page.selectOption("#picker",String(i));
      if(i===5){
        await page.click("#mixed");
        await expect("#plot","417.49");
        await expect("#plot","38.69");
        if(directory)await page.screenshot({path:join(directory,"screen-"+width+".png")});
        await page.click("#paper");
        await expect("#plot","501.91");
        await page.fill("#range","0");
        await expect("#plot","EXPLORING ONLY");
        await page.click("#reset");
        await expect("#plot","685.51");
      }else if(i===0){
        await expect("#plot","196.0");await expect("#plot","211.0");
        await page.selectOption("#property","City Hotel");await page.fill("#range","30");
        await expect("#plot","EXPLORING ONLY");
      }else if(i===4){
        await expect("#plot","Persisted in 2025");
        assert.deepEqual(await page.locator("#plot b").allTextContents(),["45","6","2"]);
        await page.fill("#range","100");
        assert.deepEqual(await page.locator("#plot b").allTextContents(),["45","6","3"]);
        await page.selectOption("#pair","CA-CO");
      }else{
        await page.fill("#v0","50");await page.fill("#v1","30");await page.fill("#v2","200");await page.fill("#v3","11");
        assert.deepEqual(await page.locator("#calc b").allTextContents(),["20.00","10","20.00"]);
      }
      await fit(width+" idea "+i);
    }
    for(const name of ["bundle","markets","fresh","method","search"]){
      await tab(name);
      if(name==="bundle"){
        await expect("#counts","1,710");await expect("#business","Scottish Parliament");
        assert.equal(await page.locator("#combination option").count(),12);
        if(directory)await page.screenshot({path:join(directory,"builder-"+width+".png")});
        for(let i=0;i<12;i++)await page.selectOption("#combination",String(i));
        await page.selectOption("#combination","8");await expect("#business","power washer");
        await page.locator("#pasting summary").click();
        await page.fill("#paste","wrong");await page.click("#mine");await expect("#parseError","two nonempty");
        await page.fill("#paste","West | Pump installation\nNorth | Supply and installation of pumps\nSouth\tPump maintenance\nEast\tPump repairs");
        await page.click("#mine");await expect("#business","pump · installation + maintenance");
        await page.selectOption("#min","3");await expect("#business","Insufficient");
        await page.click("#usePublic");await expect("#business","Scottish Parliament");
      }
      if(name==="markets"){
        await expect("#topicChart","grounds maintenance");
        await page.selectOption("#pool","control");await expect("#topicChart","software licence");
      }
      if(name==="search"){
        await expect("#out","XYL + URI + WM");
        await page.uncheck("#src5");await expect("#out","No supported connection");
        await page.click("#restore");await expect("#out","XYL + URI + WM");
        await page.locator("#main .card summary").click();
        const input=JSON.parse(await page.inputValue("#book"));
        input.evidence[0].text="<img src=x onerror=alert(1)> Not evidence.";
        await page.fill("#book",JSON.stringify(input));await page.click("#apply");
        assert.equal(await page.locator("img").count(),0);
        await page.fill("#book","{}");await page.click("#apply");await expect("#error","Check");
        await page.click("#restore");
      }
      await page.evaluate(()=>document.querySelectorAll("details").forEach(x=>x.open=true));
      await fit(width+" "+name);
    }
  }
  assert.deepEqual(errors,[]);
  console.log("Offline UI passed at four widths. Eight ventures, three interactive studies, evidence edits, market and model views. No requests.");
}finally{
  if(errors.length)console.error(errors.slice(0,3));
  await browser.close();
}
