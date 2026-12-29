// Turn a scored blind experiment into one offline evidence viewer.
// Use synthetic cases only. No inference, analytics, inputs or network calls.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const [dir, out] = process.argv.slice(2);
if (!dir || !out) throw Error("Supply a scored study directory and HTML output path");
const read = name => JSON.parse(readFileSync(join(dir,name+".json"),"utf8"));
const verdict = JSON.parse(execFileSync(process.execPath,[fileURLToPath(new URL("./score.mjs",import.meta.url)),dir]));
const cases = read("cases"), batches = read("batches"), {key} = read("mapping"), brief = read("brief");
const direct = read("ready-direct"), broker = read("ready-broker"), rubric = read("rubric");
const esc = x => String(x).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const labels = {solo:"Solo analyst",direct:"Direct messages",broker:"Manager summary",small:"Small local model"};
const roles = Object.keys(labels);
const dollars = n => new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",maximumFractionDigits:2,minimumFractionDigits:0}).format(n);
const get = (list,id) => list.find(r=>r.id===id);
const company = s => s.split(",")[0].replace(/^\[01\]\s*/,"");
const line = (label,value) => '<p><strong>'+esc(label)+'</strong> '+esc(value)+'</p>';
const navigation = cases.map(({records},i)=>`<button aria-controls="c${i}" aria-pressed="${i===0}"><span>0${i+1}</span>${esc(company(records))}</button>`).join("");
const articles = cases.map(({id,records},i) => {
  const row = get(verdict.rows,id), oracle = get(rubric,id), a = get(direct,id), b = get(broker,id);
  const cards = roles.map(arm=>{
    const review = row.byArm[arm];
    const answer = get(batches,id).answers[key[id].indexOf(arm)];
    return `<section><h3>${labels[arm]}<small class="${review.bothPass?"ok":"bad"}">${review.bothPass?"Passed":"Failed"}</small></h3>
      <p class="answer">${esc(answer)}</p><details><summary>See both verdicts</summary>
      ${review.reasons.map((r,k)=>line("Reader "+(k+1)+" · "+(review.votes[k]?"Pass":"Fail"),r)).join("")}
      </details></section>`;
  }).join("");
  const rows = records.split("\n").map(r=>`<li><b>${esc(r.slice(1,3))}</b><div>${esc(r.slice(5))}</div></li>`).join("");
  return `<article id="c${i}" ${i?"hidden":""}>
    <div class="eyebrow">Case 0${i+1} of ${cases.length} · Fictional business</div>
    <h1>${esc(company(records))}</h1>
    <p class="intro">What would you change, if anything? Look for the net gain and the condition that could erase it.</p>
    <ol>${rows}</ol>
    <details class="reveal"><summary>Reveal the findings</summary><div class="key">
      <strong>${esc(dollars(oracle.net))}</strong><span>Expected incremental contribution</span>
      <p>${esc(oracle.mechanism)}</p>
      <details><summary>Check the arithmetic</summary>${oracle.requiredFacts.map(v=>'<p>'+esc(v)+'</p>').join("")}<p>${esc(oracle.kill)}</p></details></div>
    <div class="cards">${cards}</div>
    <details class="trace"><summary>Follow the analysts’ messages</summary>
    <h3>Initial briefs</h3>${line("Odd rows",a.a)}${line("Even rows",a.b)}
    <h3>Each analyst gets the other brief</h3>${line("Odd rows",a.updateA)}${line("Even rows",a.updateB)}
    <h3>Each analyst gets a shared summary</h3>${line("Manager",get(brief,id).answer)}${line("Odd rows",b.updateA)}${line("Even rows",b.updateB)}
    </details></details></article>`;
}).join("");
const js = `const controls=document.querySelectorAll("nav button");
controls.forEach(b=>b.onclick=()=>{
  controls.forEach(x=>{x.setAttribute("aria-pressed",String(x===b));document.getElementById(x.getAttribute("aria-controls")).hidden=x!==b});
  document.querySelectorAll("article details").forEach(x=>x.open=false);
});`;
const digest = createHash("sha256").update(js).digest("base64");
const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${digest}'; base-uri 'none'; form-action 'none'">
<title>Centropy · Blind discovery</title><style>
*{box-sizing:border-box}body{color:#183732;background:#f7f6f0;font:16px/1.55 system-ui,sans-serif;margin:0}main,header{max-width:990px;margin:auto;padding:24px 26px}
header,h3{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}header{border-bottom:1px solid #ccd9d4;font-weight:650;letter-spacing:-.6px;font-size:21px}
.eyebrow,header span{letter-spacing:1.4px;text-transform:uppercase;color:#08735e;font:650 11px system-ui,sans-serif}nav{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:28px}
button{font:550 13px system-ui,sans-serif;flex:1 1 16%;text-align:left;border:1px solid #cedad3;border-radius:10px;padding:12px;color:inherit;background:white}button span{display:block;opacity:.74;font-size:11px;margin-bottom:4px}
button[aria-pressed=true],.key{background:#103c36;color:#fff}button,summary{cursor:pointer}button:hover,button:focus-visible{outline:2px solid #5fae94;outline-offset:1px}
h1,.key>strong{font:normal clamp(32px,5vw,51px)/1.15 Georgia,serif;letter-spacing:-1px;margin:10px 0}h3{margin:0 0 12px;font-size:17px}.intro{margin:0 0 24px;color:#49615b}
ol,section,.trace,.key{padding:20px;border:1px solid #d8ded9;border-radius:15px;background:white;margin:0 0 18px}li{list-style:none;padding:14px 0;display:flex;gap:18px}li+li{border-top:1px solid #e3e9e5}li b{color:#407564;font:600 13px monospace;padding-top:4px}
.reveal>summary{background:#006d57;color:white;width:fit-content;padding:12px 18px;border-radius:9px;margin-bottom:20px}.key{background:#103c36}.key span{display:block;color:#abebd8}.key summary{color:#d3f9e8}
.cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.cards section{overflow-wrap:anywhere}.answer{white-space:pre-wrap}summary{font-size:14px;color:#006650;font-weight:650}.ok,.bad{padding:3px 9px;border-radius:20px;font-size:12px;background:#def5e8;color:#125942}.bad{background:#ffe6de;color:#982a15}
footer{border-top:1px solid #d4ded6;margin:28px 0;padding-top:18px;font-size:14px;color:#49615b}footer p{max-width:85ch}.trace h3{margin-top:22px}
@media(max-width:700px){main,header{padding:16px}.cards{display:block}button{flex-basis:29%;padding:8px;overflow-wrap:anywhere}ol,section,.trace,.key{padding:14px}li{gap:11px}}
</style></head><body><header>Centropy<span>Blind discovery · Offline replay</span></header><main>
<nav aria-label="Choose a fictional business">${navigation}</nav>${articles}
<footer><details><summary>How the experiment worked</summary>
<p>All answers are saved from the experiment. The participants received raw records and a request for the strongest profitable action or no action. No menu of ideas or answer key was supplied.</p>
<p>The solo Codex analyst saw the full book. Two Codex teams divided the records into odd and even rows. After initial briefs, analysts either received the other brief directly or a manager’s broadcast. Each team’s final reader saw both briefs and both revisions. The small local Qwen2.5 1.5B model received the full book with a 192-token limit. The models had different resource budgets.</p>
<p>Two fresh Codex readers graded each shuffled answer against a prior key. A pass requires both to accept the action, arithmetic, citations, conditions for rejection and respect for constraints. Five fictional cases cannot establish reliability in real companies. No action was taken.</p>
</details></footer></main><script>${js}</script></body></html>`;
writeFileSync(out,html,{flag:"wx",mode:0o600});
