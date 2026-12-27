'use strict';
const {server,origin}=require('./view.cjs'),assert=require('node:assert/strict'),fs=require('node:fs');
const {sha}=require('./fixtures.cjs'),{chromium}=require('playwright');
(async()=>{
  let browser;
  try{
    await new Promise((ok,fail)=>server.on('error',fail).listen(3456,'127.0.0.1',ok));
    const url=origin+'/08-workspace.html';
    const checksum=sha(fs.readFileSync('08-workspace.html'));
    assert.equal((await fetch(origin+'/case.json')).status,404);
    browser=await chromium.launch({executablePath:process.env.CHROMIUM||chromium.executablePath(),args:['--disable-background-networking']});
    const page=await browser.newPage({viewport:{width:1280,height:800}});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',req=>{if(req.url()!==url||req.method()!=='GET')errors.push(req.url())});
    const response=await page.goto(url);
    assert.equal(sha(await response.body()),checksum);
    await page.click('#event-10');await page.click('#role-finance');await page.click('#respond');await page.click('#confirm');
    await page.reload();await page.click('#role-owner');
    assert.equal(await page.innerText('#estimate'),'Withdrawn');
    assert.match(await page.innerText('.proofrows'),/Booked line\s+\$150,000/);
    assert.deepEqual(errors,[]);
    console.log('PASS loopback only, Chromium',browser.version(),url,'SHA-256',checksum);
    console.log('PASS E10 Finance challenge → reload → Owner shows Withdrawn and historical $150,000. GET /case.json returned 404.');
  }finally{if(browser)await browser.close();server.closeAllConnections();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
