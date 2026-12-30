// Look for two separately purchased stages of work on a common subject.
// The vocabulary describes jobs, never a list of companies or target sectors.
export type Purchase={buyer:string; title:string; url?:string; id?:string; day?:string};
const stages=[
  ["assessment","assessment assessments surveys survey advisory consulting consultancy audit audits review evaluation"],
  ["design","planning design development engineering specification"],
  ["supply","supply supplying purchase purchasing procurement acquisition licence licences licensing"],
  ["rental","leasing lease rental hire"],
  ["installation","installation installing install build construction implementation commissioning"],
  ["operation","operation operating operations hosting monitoring management"],
  ["training","training education coaching"],
  ["inspection","testing test inspection inspections certification"],
  ["maintenance","repair repairs maintenance servicing refurbishment upgrade upgrades replacement restoration"],
  ["collection","collection removal disposal recycling transport carriage"],
] as const;
const stageWords=new Map<string,number>();
stages.forEach(([,s],i)=>s.split(" ").forEach(w=>stageWords.set(w,i)));
const ignore=new Set(("annual authority awarded award board borough call care city community company corporate county contract contracts " +
  "commission council department district direct delivery england equipment extension facilities framework general goods group health " +
  "hospital housing including integrated international local limited london national network notice organisation partnership phase " +
  "plan programme project provision public regional scheme school schools scotland service services site sites solutions specialist " +
  "support system systems term trust university various wales work works years young people these this with from into across " +
  "under further other behalf related associated together building buildings additional existing strategic outsourced providing " +
  "estate estates external internal competitive restricted tender process access single central commercial centres centre multi " +
  "minor ongoing technical large small united northern ireland refresh general dynamic arrangement planned " +
  "preventative required contract provision programmes lots renewal requirement requirements enterprise agreement quality specialist " +
  "reference award based response temporary permanent facilities area high value common wider future").split(" "));
function words(s:string){return s.toLowerCase().match(/[a-z]{3,}/g)??[]}
function extract(row:Purchase){
  const terms=words(row.title);
  const jobs=new Set(terms.flatMap(w=>stageWords.has(w)?[stageWords.get(w)!]:[]));
  const tokens=new Set(terms.filter(w=>!ignore.has(w)&&!stageWords.has(w)&&w.length>=4).map(w=>
    w.length>=5&&!/(ss|is|us|ies)$/.test(w)?w.replace(/s$/,""):w));
  return {row,jobs,tokens,buyer:row.buyer.toLowerCase().replace(/\b(ltd|limited|plc|the)\b/g,"").replace(/[^a-z0-9]/g,"")};
}
export function bundles(early:Purchase[],later:Purchase[]=[],min=2){
  if(early.length+later.length>5000 || !Number.isInteger(min)||min<1||min>5)throw Error("Invalid study size");
  for(const r of [...early,...later])if(typeof r.title!=="string"||typeof r.buyer!=="string"||r.title.length>260||r.buyer.length>360||!r.title.trim()||!r.buyer.trim())throw Error("Invalid purchase");
  const laterIds=new Set(later.map(r=>r.id).filter(Boolean));
  if(early.some(r=>r.id&&laterIds.has(r.id)))throw Error("Overlapping purchase samples");
  const groups=new Map<string,ReturnType<typeof extract>[]>();
  for(const r of early.map(extract)){
    if(!r.jobs.size||!r.buyer)continue;
    for(const t of r.tokens){const a=groups.get(t)??[];a.push(r);groups.set(t,a)}
  }
  const candidates=[];
  for(const [topic,rows] of groups){
    if(rows.length<2*min)continue;
    const indices=[...new Set(rows.flatMap(r=>[...r.jobs]))].sort((a,b)=>a-b);
    for(const [i,a] of indices.entries())for(const b of indices.slice(i+1)){
      const joint=rows.filter(r=>r.jobs.has(a)&&r.jobs.has(b));
      const one=rows.filter(r=>r.jobs.has(a)&&!r.jobs.has(b));
      const two=rows.filter(r=>r.jobs.has(b)&&!r.jobs.has(a));
      const right=new Set(two.map(r=>r.buyer));
      const left=new Set(one.map(r=>r.buyer));
      // Different buyers must support each side. Do not double-count a shared buyer.
      const u=[...left].filter(n=>!right.has(n)).length;
      const v=[...right].filter(n=>!left.has(n)).length;
      if(Math.min(u,v)<min)continue;
      const first=stages[a]![0], second=stages[b]![0];
      candidates.push({topic,first,second,a,b,u,v,one:one.map(r=>r.row),two:two.map(r=>r.row),
        joint:joint.map(r=>r.row),score:Math.min(u,v)*10+u+v});
    }
  }
  candidates.sort((x,y)=>Number(!!x.joint.length)-Number(!!y.joint.length)||y.score-x.score||
    (x.topic<y.topic?-1:x.topic>y.topic?1:x.a-y.a||x.b-y.b));
  // Inspect later observations only after ranking. Preserve negative results.
  const check=later.map(extract);
  const seen=new Set<string>();
  return candidates.filter(c=>{if(seen.has(c.topic))return false;seen.add(c.topic);return true}).slice(0,12).map(c=>{
    const combined=check.filter(r=>r.tokens.has(c.topic)&&r.jobs.has(c.a)&&r.jobs.has(c.b)).map(r=>r.row);
    const title=c.topic+" · "+c.first+" + "+c.second;
    return {...c,title,combined,
      product:"Offer "+c.first+" and "+c.second+" under one agreement for buyers procuring “"+c.topic+"”. One supplier would own the handoff and invoice only after both acceptance checks.",
      test:"Start with the buyer of the first job. Ask for the separate quotes and last three handoff records. Compare total fees, delays and rework against one combined quote. Require a paid repeat before expanding.",
      stop:"Reject if the titles refer to different assets, the jobs must be independent, there is no handoff cost, a current supplier already solves it for less or no buyer would switch."};
  });
}

// Accept ordinary two-column spreadsheet pastes with no formula evaluation.
export function parsePurchases(text:string): Purchase[] {
  if(text.length>1500000)throw Error("Input too large");
  const lines=text.split(/\r?\n/).filter(s=>s.trim());
  if(!lines.length || lines.length>5000)throw Error("Invalid row count");
  return lines.map(s=>{
    const pair=s.split(s.includes("\t")?"\t":"|").map(x=>x.trim());
    const [buyer,title]=pair;
    if(pair.length!==2||!buyer||!title||buyer.length>360||title.length>260)
      throw Error("Expected buyer and purchase title");
    return {buyer,title};
  });
}
