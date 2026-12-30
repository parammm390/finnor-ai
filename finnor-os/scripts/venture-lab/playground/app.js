import {findVentures} from "../../../packages/orchestration/src/venture-discovery";
import {VentureBook} from "../../../packages/shared-types/src/venture-discovery";
import {bundles,parsePurchases} from "../../../packages/shared-types/src/venture-bundles";
import {qualify} from "../qualify";

const D=SNAPSHOT;
const $=id=>document.getElementById(id);
const main=$("main");
const esc=x=>String(x).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const fmt=(n,digits=0)=>n.toLocaleString("en-US",{minimumFractionDigits:digits,maximumFractionDigits:digits});
const link=(url,s)=>/^https:\/\/[a-z0-9.-]+\//i.test(url)?`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(s)} ↗</a>`:esc(s);
const p=x=>`<p>${esc(x)}</p>`;
const sum=xs=>xs.reduce((a,b)=>a+b,0);
const block=(title,body)=>`<article><h3>${esc(title)}</h3>${p(body)}</article>`;
const detail=(title,html)=>`<details><summary>${esc(title)}</summary>${html}</details>`;
const select=(id,label,options,value)=>`<select id="${id}" aria-label="${esc(label)}">${Object.entries(options).map(([k,t])=>`<option value="${esc(k)}" ${String(k)===String(value)?"selected":""}>${esc(t)}</option>`).join("")}</select>`;
const stats=rows=>`<div class="slab">${rows.map(([n,t])=>`<div><b>${esc(n)}</b><span>${esc(t)}</span></div>`).join("")}</div>`;
const chart=(rows,d=2)=>{
  const max=Math.max(1,...rows.map(r=>r[1]));
  return rows.map(([name,n,em])=>`<div class="bar ${em?"em":""}"><span>${esc(name)}</span><div><i style="width:${100*n/max}%"></i></div><b>${fmt(n,d)}</b></div>`).join("");
};
const grid=(columns,rows)=>`<table><thead><tr>${columns.map(x=>`<th>${esc(x)}</th>`).join("")}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(t=>`<td>${esc(t)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
const label=t=>`<div class="label">${esc(t)}</div>`;
const source=(s,role=s.role,external=true)=>`<div class="cite"><b>${esc(role)} · ${esc(D.names[s.ticker]??s.ticker)} · ${esc(s.date)}</b>${p(s.text)}${external?link(s.url,"Original filing"):esc(s.url)}</div>`;
const evidence=c=>c.evidence.map((r,i)=>source(r,["Problem A","Problem B","Possible capability","Possible substitute to check"][i])).join("");
const slider=(title,min,max,step,initial)=>`<div class="controls"><label for="range">${esc(title)}</label><input id="range" type="range" min="${min}" max="${max}" step="${step}" value="${initial}"><output for="range" id="num"></output><button id="reset">Reset</button></div><div aria-live="polite" id="plot"></div>`;
function setup(initial,render,selects=[]){
  const refresh=()=>render(+$("range").value);
  $("range").oninput=refresh;
  for(const id of selects)$(id).onchange=refresh;
  $("reset").onclick=()=>{$("range").value=initial;refresh()};
  refresh();
}
const view=qualify(D.discovery,D.affiliations),fresh=qualify(D.fresh,D.affiliations);
const list=D.discovery.candidates;
const order=[5,0,4,2,7,1,6,3];
const names=["Booking continuity","Mobile wash bays","Failure licensing","Payment rule trials","Capital decisions","Recycling reserves","Carbon claim recall","Software diligence"];
let current=5,page="ideas",stream="mixed",search=structuredClone(D.sample);
const intro=[
  "Which arrivals should a hotel recheck if its booking system goes offline?",
  "Could small equipment depots share a licensed washwater service?",
  "What if experts earned royalties every time a test exposed a new AI failure?",
  "Can payment partners discover where they disagree before a rule goes live?",
  "Which investment decisions would change if carbon had a second price?",
  "Could haulers buy a backup destination before a recycling load gets turned away?",
  "What happens to a customer’s environmental claim when its evidence changes?",
  "Can a buyer test exactly how an implementation would fail before signing?"
];
function studio(){
  const idea=D.ideas[current],id=idea.id;
  const proof=[id,...idea.also??[]].map(k=>list.find(c=>c.id===k));
  const audit=D.audit.purchases.rows[id];
  const rec=D.audit.filings.rows[id];
  const gate=view.find(g=>g.id===id);
  const note=gate.reasons.length?`<div class="verdict">Held for review · ${esc(gate.reasons.join(" and "))}. The original draft is preserved below. Seek separate customer evidence.</div>`:"";
  const nav=order.map((i,j)=>`<button data-idea="${i}" aria-pressed="${i===current}"><span>0${j+1} &nbsp; ${esc(D.ideas[i].market)}</span>${esc(names[i])}</button>`).join("");
  main.innerHTML=`<div class="layout"><aside>${label("Venture shortlist")}${nav}${select("picker","Select venture",Object.fromEntries(names.map((n,i)=>[i,n])),current)}
    <p>24 connections became eight proposed businesses. Three have working tests. None has a confirmed buyer.</p>
    <p>Company names identify source material only.</p></aside>
    <section><div class="row">${label(idea.market+"  /  "+proof[0].evidence.slice(0,3).map(r=>r.ticker).join(" + "))}<span class="tag">${[0,4,5].includes(current)?"Prototype tested":"Hypothesis only"}</span></div>
    <h1>${esc(intro[current])}</h1><p class="lede">${esc(idea.product)}</p>${note}
    <div id="pilot"></div>
    <div class="grid">${block("Who could pay?",idea.buyer)}${block("How it could earn money",idea.model)}${block("The underlying problem",idea.problem)}${block("What already exists",idea.alternative)}</div>
    <div class="card">${label("Proposed field test · outstanding")}<h2>${esc(idea.title)}</h2>${p(idea.experiment)}<p><b>When to walk away</b></p>${p(idea.stop)}${detail("How the idea was developed",p(idea.transfer))}</div>
    <div class="card">${label("Evidence review")}<h2>What the filings actually say</h2>
    <p>The search linked related passages. Codex drafted this proposal from those links. A stated risk may never occur. An analogy may be wrong.</p>
    ${proof.map((c,i)=>detail((i?"Additional lead":"Original lead")+" · "+c.evidence.map(s=>s.ticker).join(" / "),evidence(c))).join("")}
    ${detail("Did the problem appear again in 2025?",rec.map(r=>`<p>${esc(r.ticker)} · ${r.same?link(r.same.url,r.same.exact?"Verbatim repeat":r.same.meets?"Similar disclosure":"Below similarity threshold"):"No observation"}</p>`).join("")+p("Repeating a disclosure cannot establish a purchase."))}
    ${detail("External buying signals · "+audit.related+" related, "+audit.strict+" specific",p("The category search covered 3,211 UK procurements. Specific matches require one term from every group. A miss cannot rule out a market.")+p("Groups  ·  "+idea.specific.map(s=>s.join(" / ")).join("  +  "))+audit.examples.map(s=>`<p>${link(s.url,s.title)} · ${esc(s.buyer)}</p>`).join("")+licence())}</div></section></div>`;
  const change=i=>{current=Number(i);studio();window.scrollTo(0,0)};
  document.querySelectorAll("[data-idea]").forEach(b=>b.onclick=()=>change(b.dataset.idea));
  $("picker").onchange=e=>change(e.target.value);
  if(current===5)recycling();
  else if(current===0)hotel();
  else if(current===4)capital();
  else economics();
}
function licence(){return `<p class="sub">${link(D.audit.purchases.licence,D.audit.purchases.attribution)}</p>`}
function apportion(total,weights){
  const w=sum(weights);
  const q=weights.map(x=>Math.floor(total*x/w));
  const order=q.map((_,i)=>i).sort((i,j)=>((total*weights[j])%w)-((total*weights[i])%w));
  const spare=total-sum(q);
  for(let i=0;i<spare;i++)q[order[i]]++;
  return q;
}
function recycling(){
  const d=D[stream];
  const test=d.test;
  $("pilot").innerHTML=`<section class="lab">${label("Capacity experiment · New York City · Jan–Oct 2026")}<h2>How many tons go uncovered?</h2>
  <p class="sub">Replay 59 districts with simulated reservations. Less is better. Each pool is confined to its borough.</p>
  <div class="controls"><button id="mixed" aria-pressed="${stream==="mixed"}">Metal, glass &amp; plastic</button><button id="paper" aria-pressed="${stream==="paper"}">Paper</button></div>
  ${slider("Cut reservations by",0,10,.5,3)}
  <p class="verdict ${test.passed?"good":""}"><b>Fixed test at 3% · ${test.passed?"Passed the volume screen":"Missed the volume screen"}</b><br>
  ${stream==="mixed"?"Peak allocation reduced modeled shortfall by "+fmt((1-test.peak/test.independent)*100,1)+"%. A simpler average allocation reached zero. Test that simpler rule first.":"Peak allocation reduced modeled shortfall by "+fmt((1-test.peak/test.independent)*100,1)+"%. It fell "+fmt((test.peak-test.independent/2)/100,2)+" tons short of the 50% target."}</p>
  ${detail("What changed after the first failure?",p("Independent district reservations used the 90th percentile of Jan 2019–Dec 2023 volume. In 2024–25, paper shortfalls rose from 580.24 to 612.89 tons after pooling and a flat 3% cut. At full capacity, pooling left only 74.69 tons uncovered.")+p("For the next ten months we set borough reservations in advance, weighting by each borough’s highest month in 2024–25. The same total was also allocated by historical averages. The peak rule must halve shortfall, beat the flat cut and leave no borough worse than independent reservations. We then transferred the same rule to the other stream. Both streams share a city and a calendar."))}
  <p class="sub">${link(d.url,"NYC sanitation data")} · Monthly tons collected are a proxy for demand. No refusal tickets, outlet permits, routes, prices or actual standby contracts were observed.</p></section>`;
  for(const key of ["mixed","paper"])$(key).onclick=()=>{stream=key;recycling()};
  setup(3,cut=>{
    $("num").textContent=cut+"%";
    const flat=d.history.map(h=>Math.floor(h.caps*(200-cut*2)/200));
    const budget=sum(flat);
    const peak=apportion(budget,d.history.map(h=>Math.max(...h.weights)));
    const mean=apportion(budget,d.history.map(h=>sum(h.weights)));
    const rows=test.rows.map((r,i)=>{
      const loss=n=>sum(r.records.map(t=>Math.max(0,t.actual-n)));
      return [r.borough,r.independent,loss(flat[i]),loss(peak[i]),loss(mean[i])];
    });
    const totals=[1,2,3,4].map(j=>sum(rows.map(r=>r[j])));
    $("plot").innerHTML=`${label((cut===3?"Recorded scenario":"Exploring only")+" · "+fmt(budget/100,2)+" tons reserved monthly")}
      ${chart(["Independent","Flat pooling","Peak allocation","Mean allocation"].map((t,i)=>[t,totals[i]/100,i===2]))}
      ${detail("Borough totals · tons",grid(["Borough","Alone","Flat","Peak","Mean"],rows.map(([a,...xs])=>[a,...xs.map(n=>fmt(n/100,2))])))}
      <p class="sub">The independent comparison keeps its original capacity. All three pooled alternatives share the reduced total.</p>`;
  });
}
function hotel(){
  $("pilot").innerHTML=`<section class="lab">${label("Continuity drill · 2017 arrivals")}<h2>Find stale bookings before check-in</h2>
  <p class="sub">Assume a three-day outage. Count later cancellations and no-shows reached by a limited number of reconfirmations. More hits are better. No booking is released.</p>
  <div class="controls">${select("property","Property",{Overall:"Both hotels","Resort Hotel":"Resort hotel","City Hotel":"City hotel"},"Overall")}</div>
  ${slider("Daily share checked",5,50,5,20)}
  <div class="verdict"><b>Fixed test at 20% · Failed</b><br>The model found 196 stale entries. Checking the shortest advance bookings first found 211. Keep the simpler rule for further testing.</div>
  <p class="sub">Historical rates learned from 2015–16. The daily allowance is rounded down separately at each hotel. Random selection is shown in expectation. These two anonymized hotels have no identified link to the issuers above. There was no observed outage.</p>
  <p class="sub">${link("https://doi.org/10.1016/j.dib.2018.11.126","Antonio, Almeida & Nunes · Hotel booking demand datasets")} via TidyTuesday</p></section>`;
  setup(20,rate=>{
    $("num").textContent=rate+"%";
    const d=D.curves[$("property").value][rate];
    $("plot").innerHTML=stats([[fmt(d.eligible),"Eligible bookings"],[fmt(d.checked),"Rechecked"],[fmt(d.stale),"All stale entries"]])+
      label((rate===20?"Fixed share":"Exploring only")+" · stale entries reached")+
      chart([["Model",d.model,true],["Shortest lead",d.shortest],["Longest lead",d.longest],["Random",d.random]],1);
  },["property"]);
}
function capital(){
  const states=Object.keys(D.metros).sort(),pairs=[];
  for(const [i,a] of states.entries())for(const b of states.slice(i+1))pairs.push(a+"-"+b);
  const options=Object.fromEntries(pairs.map(pair=>[pair,pair.split("-").map(k=>D.metros[k]+" ("+k+")").join(" vs ")]));
  $("pilot").innerHTML=`<section class="lab">${label("Capital screen · U.S. electricity · 2024–25")}<h2>Would a different project win?</h2>
  <p class="sub">Compare 45 hypothetical location pairs across ten states. Add a planning price for production emissions to each state’s commercial power price. See whether a reversal lasts a second year.</p>
  ${slider("Price per metric ton of CO₂",0,200,5,75)}
  <div class="controls">${select("pair","Location pair",options,"CO-IL")}</div><div id="detail"></div>
  <div class="verdict"><b>Fixed test at $75 · Failed</b><br>Six pairs changed ranking. Two changes persisted. We required at least three changes with more than half persisting. At $100 only three of six persisted.</div>
  <p class="sub">The cities come from Equinix’s 2024 filing. The planning price is borrowed from Carnival. A state average cannot capture delivered electricity, local tariffs, contracts, capacity or project economics. No cash savings are measured.</p>
  <p class="sub">EIA data · ${Object.entries(D.sources).map(([k,r])=>link(r.url,k==="gen"?"Generation":k==="sales"?"Commercial rates":"Emissions")).join(" · ")}</p></section>`;
  setup(75,price=>{
    $("num").textContent="$"+price;
    const get=(pair,year)=>{
      const [a,b]=pair.split("-").map(k=>D.inputs[year][k]);
      const cash=a.sales-b.sales, delta=a.rate-b.rate, score=cash+price*delta;
      return {cash,score,delta,flip:cash*score<0?Math.sign(score):0};
    };
    const flags=pairs.filter(k=>get(k,2024).flip);
    const stable=flags.filter(k=>get(k,2024).flip===get(k,2025).flip);
    $("plot").innerHTML=label(price===75?"Fixed price":"Exploring only")+stats([[pairs.length,"Location pairs"],[flags.length,"Reversals in 2024"],[stable.length,"Persisted in 2025"]]);
    const pair=$("pair").value;
    $("detail").innerHTML=grid(["Year","Cash gap","Adjusted","Flips?"],[2024,2025].map(y=>{
      const {cash,score,flip}=get(pair,y);
      return [y,fmt(cash,2),fmt(score,2),flip?"Yes":"No"];
    }))+`<p class="sub">${esc(pair.split("-").join(" minus "))} · dollars per MWh. A negative gap favors the first state.</p>`+
      detail("Pairs with a lasting reversal",p(stable.join(", ")||"None at this price."));
  },["pair"]);
}
function economics(){
  $("pilot").innerHTML=`<div class="lab">${label("Test your assumptions · optional")}<h2>Is one buyer worth serving?</h2>
  <p>Use estimates in one currency over one year. No amounts are assumed. This only tests the shape of the business.</p>
  <div class="grid">${["Annual price per buyer","Direct cost per buyer","Total fixed costs","Reachable buyers"].map((t,i)=>`<label>${t}<br><input id="v${i}" type="number" min="0" step="${i===3?1:0.01}" max="100000000" placeholder="Unknown"></label>`).join("")}</div>
  <div aria-live="polite" id="calc"></div></div>`;
  const fields=[0,1,2,3].map(n=>$("v"+n));
  for(const field of fields)field.oninput=()=>{
    const values=fields.map(v=>Math.round(v.valueAsNumber*100));
    const [price,cost,fixed,buyers]=values,margin=price-cost;
    $("calc").innerHTML=fields.some(f=>!f.value||!f.validity.valid) ||!Number.isSafeInteger(margin*(buyers/100))?
      p("Enter four valid values within the calculation range."):margin<=0?p("Stop. Each additional buyer contributes zero or less."):
      stats([[fmt(margin/100,2),"Contribution per buyer"],[fmt(Math.ceil(fixed/margin)),"Buyers to break even"],[fmt((margin*(buyers/100)-fixed)/100,2),"Scenario after fixed costs"]])+p("Hypothetical figures only. No customer commitment or sales are recorded.");
  };
}
function searchPage(){
  main.innerHTML=`${label("Local discovery · same matching function as the owner workflow")}<h1>What do these companies have in common?</h1>
    <p class="lede">Start with six real disclosures and no business proposal. Uncheck WM to remove the potential capability. Add your own observations below to test a different market.</p>
    <div class="dark" id="out" aria-live="polite"></div><section class="card">
    <div class="row"><h2>Source observations</h2><button id="restore">Restore six filings</button></div><div id="checks"></div>
    ${detail("Use your own public evidence",p("Paste up to 48 observations using the same format. Set issuer to the economic group identifier for all related companies. Use the roles constraint, asset, substitute or contradiction. Nothing is sent or saved. Reloading resets this page.")+`<textarea id="book" rows="13" aria-label="Public evidence JSON" maxlength="131072" spellcheck="false"></textarea><div class="row"><button class="primary" id="apply">Replace observations</button><span id="error" role="alert"></span></div>`)}
    </section>${detail("How this differs from the large search",p("This compact version looks for overlapping terms in two separately reported constraints and a capability. Related evidence can add an alternative or block a lead. The larger research job uses embeddings, hundreds of filings and a separate drafting step. Neither engine can verify the identity, legal independence or truth of user-entered records."))}`;
  const run=()=>{
    const evidence=search.evidence.filter((_,i)=>$("src"+i).checked);
    const leads=evidence.length?findVentures({cutoff:search.cutoff,evidence}).leads:[];
    $("out").innerHTML=label(evidence.length+" observations · "+leads.length+" connections")+(leads.length?leads.map(r=>`<h2>${esc(r.signal.join(" · "))}</h2>${p(r.sources.map(s=>s.ticker).join(" + "))}
      ${r.challenge?p((r.stage==="blocked"?"Hold for conflicting evidence. ":"Compare an existing alternative. ")+r.challenge.text):""}
      ${r.stage==="blocked"?"":p(r.question)}`).join(""):`<h2>No supported connection</h2><p>Look for two independent descriptions of the same problem and a third company’s usable capability.</p>`);
  };
  const mount=()=>{
    $("book").value=JSON.stringify(search,null,2);
    $("error").textContent="";
    $("checks").innerHTML=search.evidence.map((s,i)=>`<div class="line"><label><input type="checkbox" id="src${i}" checked>${esc(s.ticker)}</label><span>${label(s.role+" · "+s.date)}${p(s.text)}<p class="sub">${esc(s.url)}</p></span></div>`).join("");
    $("checks").onchange=run;
    run();
  };
  $("restore").onclick=()=>{search=structuredClone(D.sample);mount()};
  $("apply").onclick=()=>{
    try{
      const parsed=VentureBook.parse(JSON.parse($("book").value));
      if(parsed.drafts || parsed.cutoff>new Date().toISOString().slice(0,10))throw Error("Invalid study");
      findVentures(parsed);
      search=parsed;mount();
    }catch{$("error").textContent="Check the format, dates and distinct source IDs. No drafts accepted."}
  };
  mount();
}
function markets(){
  const m=D.markets;
  main.innerHTML=`${label("Purchase discovery · UK Find a Tender · 2025")}<h1>Where did new buyers show up?</h1>
    <p class="lede">Centropy learned pairs of words from award titles without a list of sectors. It ranked them by how many buyers and months they appeared in. We locked the first six months before counting later matches.</p>
    ${stats([[fmt(m.train),"Early procurements"],[fmt(m.evaluation),"Later procurements"],[m.topHits+" / 10","Ranked phrases repeated"],[m.controlHits+" / 10","Comparison phrases repeated"]])}
    <section class="card"><h2>Explore the shortlist</h2><p>A hit requires at least two different later buyer names new to that phrase. The comparison draws ten other phrases at random after the top ten have been taken. Selection favors terms with a strong early base.</p>
    <div class="controls">${select("pool","Group",{top:"Top ten phrases",control:"Random comparison"},"top")}</div>
    <div id="topicChart"></div><h3>Inspect the purchases</h3><div class="controls"><select id="topic" aria-label="Topic"></select></div><div id="purchases"></div></section>
    <section class="lab">${label("One idea from this search · no direct support")}<h2>A working machine by Monday</h2>
    <p>Some grounds teams buy equipment, some pay workshops for repairs and others contract the whole job. Could a local workshop sell a guaranteed working day to a maintenance bidder, with a replacement machine during repairs?</p>
    ${stats([[13,"Earlier buyer names"],[D.ground.count,"New-buyer awards"],[D.ground.related,"Equipment mentions"],[D.ground.specific,"Availability matches"]])}
    <p>Hold this proposal. Compare a workshop guarantee against a dealer loaner and ad hoc hire. Stop if it costs more per usable day, arrives too late or neither party will pay. The category came from the search. Codex drafted this offer before the later check.</p></section>
    <div class="card"><h3>What this test can tell us</h3><p>The seven hits are recurring phrases. “Dynamic purchasing” describes a procurement method and “care board” may just identify a buyer. Three of the five more concrete labels chosen before scoring cleared the threshold. Name changes can create false matches. The original eight-offer check had already exposed some award examples. Treat this as exploratory evidence.</p>${licence()}</div>`;
  const selectTopic=()=>{
    const d=m[$("pool").value][+$("topic").value];
    const links=rows=>rows.length?rows.map(r=>`<p>${esc(r.day+" · "+r.buyer)}<br>${link(r.url,r.title)}</p>`).join(""):p("No match in the sample.");
    $("purchases").innerHTML=`<p><b>${d.buyers} early buyer names · ${d.additional} new names</b></p>${detail("January–June awards",links(d.items))}${detail("July–December awards from new buyer names",links(d.later))}`;
  };
  const update=()=>{
    const group=m[$("pool").value];
    $("topicChart").innerHTML=label("Distinct new buyer names in July–December")+chart(group.map(d=>[d.phrase,d.additional,d.repeated]),0);
    $("topic").innerHTML=group.map((d,i)=>`<option value="${i}">${esc(d.phrase)}</option>`).join("");
    selectTopic();
  };
  $("topic").onchange=selectTopic;
  $("pool").onchange=update;
  update();
}
function freshPage(){
  const comments={
    f087e65cfc:"Affiliated issuers repeat the same disclosure. Optimizing usage would not resolve a municipal installation restriction.",
    "82df02ab18":"The capability describes in-house production. The draft claims outsourcing. Its stop condition describes success.",
    c333106c46:"The same economic group appears twice. The third statement describes discontinued operations and offers no support for the proposed technology.",
    "13b2282755":"A payment service and a custom integration are different units. No evidence identifies Paycor as the buyer.",
    "0fd7ab3ee4":"The proposal sells an audit report but promises new infrastructure. The filings establish general reliance on IT, with no specific loss to measure.",
    "671681df54":"The proposal confuses transport capacity with metering. A physical delivery system would not establish a remedy for uninsured operating exposure."
  };
  const all=[...D.unseen,...D.offers];
  const entry=(r,i)=>{
    const c=D.fresh.candidates.find(t=>t.id===r.id);
    const draft=r.plan??r.packet?.drafts[0].draft;
    const quality=fresh.find(t=>t.id===r.id);
    if(!c||!quality||!comments[r.id])throw Error("Study changed. Review the unassessed proposals.");
    return `<article><div class="row">${label("Rank "+c.rank+" · "+c.evidence.slice(0,3).map(x=>x.ticker).join(" / "))}<span class="tag">Rejected</span></div>
      <h3>${esc(draft?.title??draft?.unit??"Invalid output")}</h3>${p(comments[r.id])}
      ${quality.reasons.length?p(quality.reasons.join(" · ")):""}
      ${detail("Exact model output",draft?Object.entries(draft).map(([k,v])=>`<p><b>${esc(k)}</b> · ${esc(v)}</p>`).join(""):p(r.text??r.result))}
      ${i>=3?detail("Separate test required by Centropy",p(r.test)+p(r.stop)):""}
      ${detail("Original evidence",evidence(c))}</article>`;
  };
  const group=D.affiliations[0];
  main.innerHTML=`${label("New company sample · 2025 filings")}<h1>What happens without a suggested business?</h1>
    <p class="lede">We selected 50 companies by identifier, excluding the initial group. We found 32 annual filings and extracted usable sections for 29 companies. The model received three passages per attempt, without the issuer labels, links or example ideas. Company names can occur in the text.</p>
    ${stats([[fmt(D.fresh.records),"Passages searched"],[D.fresh.candidates.length,"Ranked connections"],[fresh.filter(r=>r.reasons.length).length,"Held for related evidence"],[0,"Of six drafts accepted"]])}
    <section class="dark">${label("The main finding")}<h2>Two filings, one economic group</h2>${p(group.explanation)}
      <p>The first three leads went to the local model as ranked. We added a check for closely repeated wording and documented affiliations after seeing the failure. The new check also flags a third connection further down the list.</p></section>
    <p class="sub">${link(group.url,"MPLX annual report")} · Only documented affiliations are linked. Other related issuers may remain.</p>
    <section class="card"><h2>First attempt</h2><p>Qwen 2.5 1.5B Instruct generated both an idea and its rejection rule. All three drafts fit the structure. None survived review.</p></section>
    <div class="grid">${D.unseen.map(entry).join("")}</div>
    <section class="card"><h2>Second attempt</h2><p>The model now proposes a priced unit, buyer and alternative. Centropy preserves the source wording and sets a separate test on the next three eligible matches. The cases differ, so the runs cannot measure improvement between prompts.</p></section>
    <div class="grid">${all.slice(3).map((r,i)=>entry(r,i+3)).join("")}</div>
    <section class="card"><h2>All 24 connections</h2>${D.fresh.candidates.map((c,i)=>detail(c.rank+" · "+c.evidence.slice(0,3).map(s=>s.ticker).join(" / ")+" · "+(fresh[i].reasons.join(", ")||"Unverified"),evidence(c))).join("")}</section>`;
}
function method(){
  const f=D.audit.filings,m=D.audit.purchases;
  main.innerHTML=`${label("Audit trail · 2024–25")}<h1>Where the ideas came from</h1>
    <p class="lede">We started with a broad, hand-selected list of 67 public companies. Of 133 available annual filings over two years, the 2024 search used ${fmt(D.discovery.records)} passages from ${D.discovery.issuers} issuers. The extraction skipped filings with unreadable section boundaries.</p>
    ${stats([[24,"Connections kept"],[8,"Codex proposals"],[3,"Products prototyped"],[0,"Confirmed buyers"]])}
    <div class="grid">${block("1 · Search","An embedding model and a text search linked two issuers’ problems with another company’s capability. Earlier runs matched too much boilerplate. We tuned the search before locking this list.")}${block("2 · Invent","Codex proposed or merged ideas and recorded every rejection. A separate small model’s first attempt on the top match failed validation. The eight proposals are not its output.")}${block("3 · Check later filings",f.matched+" of "+f.total+" problem passages had a similar disclosure in 2025. "+f.exact+" were exact copies. Against randomly chosen other companies, "+f.comparison+" cleared the same 0.70 threshold. Repeated disclosure is weak evidence.")}${block("4 · Look for buying evidence","Across "+fmt(m.total)+" unique UK procurements, no award met the specific word combinations for any of the eight offers. We sampled Tuesdays, up to 100 notices each. Two dates hit the page cap.")}</div>
    <section class="card"><h2>Everything that went into the shortlist</h2><p>Includes the 16 connections rejected or combined. A later wording check flags five possible repetitions, including one primary idea and an additional analogy. Original decisions remain visible.</p>
    ${list.map((c,i)=>{
      const idea=D.ideas.find(v=>v.id===c.id);
      return detail(c.rank+" · "+c.evidence.slice(0,3).map(x=>x.ticker).join(" / ")+" · "+(idea?idea.title:"Set aside or combined"),p(idea?idea.product:D.archive[c.id])+(view[i].reasons.length?p("Later screen · "+view[i].reasons.join(" / ")):"")+evidence(c));
    }).join("")}</section>
    <section class="card"><h2>Limits of the evidence</h2><p>Public statements identify possible frictions. The proposals need independent buyer interviews, quotes, service constraints and a comparison against existing alternatives. The studies use public data and simulated choices. No financial effect or exclusive discovery has been established.</p>${licence()}</section>`;
}
const routes={ideas:studio,bundle:bundlePage,search:searchPage,markets,fresh:freshPage,method};
function render(){
  document.querySelectorAll("[data-page]").forEach(btn=>{
    btn.setAttribute("aria-pressed",String(page===btn.dataset.page));
    btn.onclick=()=>{page=btn.dataset.page;render();window.scrollTo(0,0)};
  });
  routes[page]();
}
let customRows=null,customText="",limit=2;
function bundlePage(){
  main.innerHTML=`${label("Offer builder · local search")}<h1>What could one supplier do end to end?</h1>
  <p class="lede">Look for two jobs bought separately by different organizations. Centropy proposes one combined service, shows the evidence and looks for a reason to drop it.</p>
  <section class="card">
    <div class="row"><h3 id="dataset"></h3><button id="usePublic">Restore UK sample</button></div>
    <details id="pasting"><summary>Use your own purchases</summary>
    <p>Copy two columns from a spreadsheet, buyer then purchase title. Use a tab or a vertical bar between the columns, one purchase per line. Omit headers. Include up to 5,000 rows. The analysis stays in this page and clears on reload.</p>
    <textarea id="paste" aria-label="Buyer and purchase title" maxlength="1500000" rows="6" placeholder="Buyer name | What they bought"></textarea>
    <div class="row"><button class="primary" id="mine">Find offers</button><span id="parseError" role="alert"></span></div></details>
    <div class="controls">${select("min","Required buyers on each side",{"2":"At least 2 buyers per job","3":"At least 3 buyers per job","4":"At least 4 buyers per job","5":"At least 5 buyers per job"},limit)}</div>
    <div id="counts"></div>
    <div class="row"><label for="combination">Proposed combination</label><select id="combination"></select></div>
    <div id="business" aria-live="polite"></div>
  </section>
  <section id="interpret" class="card"></section>`;
  $("paste").value=customText;
  const show=()=>{
    const {early,later}=customRows?{early:customRows,later:[]}:D.purchases;
    const ideas=bundles(early,later,limit);
    const frozen=!customRows&&limit===2;
    $("dataset").textContent=customRows?"Your local purchases":"UK procurement · January–June 2025";
    $("counts").innerHTML=stats([[fmt(early.length),"Purchases"],[ideas.length,"Candidate offers, up to 12"],[ideas.filter(i=>!i.joint.length).length,"No earlier joint title"],...(!customRows?[[ideas.filter(i=>i.combined.length).length,"Later title matches by topic"]]:[])]);
    $("combination").innerHTML=ideas.map((o,i)=>`<option value="${i}">${i+1}. ${esc(o.title)}</option>`).join("");
    $("combination").disabled=!ideas.length;
    $("interpret").innerHTML=`<h2>Why a matching word can mislead</h2><p>We use a vocabulary of jobs such as supply, inspection and maintenance. We infer the subject from titles. Buyers purchasing both stages separately are excluded from the minimum count on either side. A combined title can signal an existing alternative.</p>`+
      (customRows?p("Your data only uses the title search. It has no later period or independent descriptions for comparison."):
      `<p>The default run produced twelve hypotheses. We froze that list, then found three later titles on two topics. The Scottish Parliament bought managed recycling and waste services. The two apparent vehicle matches were chargers and washers. The second half of this sample had been used for other tests.</p>
      <p>After reviewing those failures, we compared the meaning of the original award descriptions. The added check requires two distinct pairs across four buyer names. Each description must rank in the closest 5% for its counterpart, compared with other buyers’ texts. This is a diagnostic of related wording. It cannot establish joint demand or novelty.</p>${licence()}`);
    function choose(){
      const o=ideas[+$("combination").value];
      if(!o){$("business").innerHTML=p("Insufficient support. Look for two different jobs on the same subject purchased by separate groups of buyers.");return}
      const support=frozen?D.context[o.topic]:null;
      const review={
        "056917-2025":"A real adjacent contract. Scottish Parliament required fully managed recycling and waste services. Check the incumbent before proposing anything.",
        "036300-2025":"False match. The asset was an electric vehicle charging point.",
        "065051-2025":"False match. The asset was a power washer."
      };
      const rows=items=>items.map(r=>`<div class="cite"><b>${esc(r.buyer)}</b><br>${r.url?link(r.url,r.title):esc(r.title)}${r.day?" · "+esc(r.day):""}${frozen&&review[r.id]?p(review[r.id]):""}</div>`).join("");
      const status=o.joint.length?"Already combined in this sample":support&&!support.supported?"Hold for weak evidence":o.combined.length?"Check existing alternatives":"Research only";
      $("business").innerHTML=`<div class="dark">${label(status)}<h2>${esc(o.title)}</h2>${p(o.product)}</div>
      <div class="grid">${block("Test with one buyer",o.test)}${block("When to reject",o.stop)}</div>
      <p class="sub">This is a rule-generated hypothesis. A shared word cannot establish that the assets, buyers or budgets are compatible. Preserve independent inspections.</p>
      ${detail(o.first+" · "+o.u+" distinct buyers exclusive to this side",rows(o.one))}
      ${detail(o.second+" · "+o.v+" distinct buyers exclusive to this side",rows(o.two))}
      ${o.joint.length?detail("Earlier joint awards",rows(o.joint)):""}
      ${support?detail(support.supported?"Two pairs have similar descriptions":"Insufficient similar descriptions",p("This additional check runs on the original sample only.")+support.witnesses.map(w=>p(w.first+" and "+w.second+" · similarity "+w.score+" · threshold "+w.threshold)).join("")):""}
      ${customRows?"":`<h3>Later check · July–December 2025</h3>${o.combined.length?rows(o.combined):p("No single later title matched both jobs and this subject. Other suppliers may already offer the combination.")}`}
      <details><summary>Make a decision</summary>
      <p>Check only what you have independently established. These answers stay in this browser until you change the offer or leave this view.</p>
      ${["The records concern the same underlying asset.","The two jobs can be sold together without compromising independence.","A buyer can show the handoff costs more than a combined quote.","A paid repeat has been confirmed."].map((t,i)=>`<p><label><input type="checkbox" class="verified" id="proof${i}"> ${t}</label></p>`).join("")}
      <p id="decision" aria-live="polite"></p></details>`;
      const update=()=>{
        const remaining=["Check the actual asset in each record.","Check independence and procurement rules.","Compare separate and joint prices including rework.","Test whether a buyer pays again."];
        const k=Array.from(document.querySelectorAll(".verified")).findIndex(n=>!n.checked);
        $("decision").textContent=k<0?"Ready for an independent review of your evidence. No sale or profit has been recorded.":"Next step · "+remaining[k];
      };
      document.querySelectorAll(".verified").forEach(el=>el.onchange=update);
      update();
    }
    $("combination").onchange=choose;
    if(frozen)$("combination").value=String(Math.max(0,ideas.findIndex(t=>t.topic==="waste")));
    choose();
  };
  $("min").onchange=()=>{limit=+$("min").value;show()};
  $("usePublic").onclick=()=>{customRows=null;customText="";limit=2;bundlePage()};
  $("mine").onclick=()=>{
    const text=$("paste").value;
    try{
      const rows=parsePurchases(text);
      bundles(rows,[],limit);
      customRows=rows;customText=text;
      $("parseError").textContent=""; $("pasting").open=false;show();
    }catch{$("parseError").textContent="Enter two nonempty columns. Limit buyer names to 360 characters and titles to 260."}
  };
  show();
}
render();
