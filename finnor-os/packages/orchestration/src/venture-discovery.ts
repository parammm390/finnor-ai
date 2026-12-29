import { VentureBook, VentureReview, type VentureLead } from "../../shared-types/src/venture-discovery";

// Offline, bounded first pass. No tenant reader, LLM or network inside a
// signed transaction. More expensive semantic exploration lives in the lab.
const stop = new Set(("from have this that those these they their unable with without might would will could should must needs " +
  "where when which business operations results financial market services costs other companies significant material risks " +
  "company system systems increases including between through require related sales impact adversely adverse ability " +
  "against certain effect provide provided provides products product using there more over into some many third changes " +
  "occur based existing relies also such than current future time only across available because reduce includes reported").split(" "));
function terms(text:string) {
  const words=(text.toLowerCase().match(/[a-z][a-z0-9-]{3,63}/g) ?? []).filter(t=>!stop.has(t));
  return new Set(words.map(t=>t.length>5 && !/(ss|us|is|ies)$/.test(t) ? t.replace(/s$/,"") : t));
}
// Copying one disclosure into separate filings can create an apparent market.
// Compare contiguous language, so sharing a subject is not enough to block it.
function phrases(text: string) {
  const t = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return new Set(t.slice(2).map((_,i) => t.slice(i,i+3).join(" ")));
}
export function repeatsDisclosure(a: string,b: string) {
  if (a.toLowerCase() === b.toLowerCase()) return true;
  const x=phrases(a), y=phrases(b);
  if (!x.size || !y.size) return false;
  let shared=0;
  for (const p of x) if (y.has(p)) shared++;
  return 2*shared/(x.size+y.size) >= .65;
}
export function findVentures(input:VentureBook):VentureReview {
  const book=VentureBook.parse(input);
  const ordered=book.evidence.slice().sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  const seen=new Set<string>();
  const rows=ordered.filter(r=>{
    const key=r.role+" "+r.text.toLowerCase().replace(/[^a-z0-9]/g,"");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(r=>({...r,words:terms(r.text),original:r}));
  const constraints=rows.filter(r=>r.role==="constraint");
  const assets=rows.filter(r=>r.role==="asset");
  const challenges=rows.filter(r=>r.role==="substitute"||r.role==="contradiction");
  const frequency=new Map<string,number>();
  for (const r of rows) for (const k of r.words) frequency.set(k,(frequency.get(k)??0)+1);
  const weight=(k:string)=>Math.log(1+rows.length/(frequency.get(k)??1));
  const candidates:{score:number;entry:VentureLead}[]=[];
  for (const [i,a] of constraints.entries()) for (const b of constraints.slice(i+1)) {
    if (a.issuer===b.issuer || repeatsDisclosure(a.text,b.text) || a.ticker.toLowerCase()===b.ticker.toLowerCase()) continue;
    const common=[...a.words].filter(t=>b.words.has(t)).sort((l,r)=>weight(r)-weight(l));
    if (!common.length) continue;
    const attached=book.drafts?.find(d=>d.sources.includes(a.id)&&d.sources.includes(b.id));
    const rivals=challenges.filter(r=>common.some(k=>r.words.has(k)));
    const challenge=(rivals.find(r=>r.role==="contradiction") ?? rivals[0])?.original ?? null;
    for (const c of assets) {
      if ([a.issuer,b.issuer].includes(c.issuer) || [a.ticker.toLowerCase(),b.ticker.toLowerCase()].includes(c.ticker.toLowerCase()))continue;
      if (c.text===a.text || c.text===b.text) continue;
      const linked=common.filter(t=>c.words.has(t));
      const draft=attached?.sources[2]===c.id?attached.draft:null;
      // The semantic path binds a proposed transfer explicitly. Automatic
      // matches require a lexical bridge and two additional shared features
      // across the three observations, avoiding a single vague keyword.
      const bridge=[...c.words].filter(t=>a.words.has(t)||b.words.has(t));
      if (!draft && (!linked.length || new Set([...bridge,...common]).size<3))continue;
      const signal=[...new Set([...linked,...common])].slice(0,4);
      const score=[...common,...bridge].reduce((n,t)=>n+weight(t),0);
      const question=draft?.experiment ?? ("Would "+a.ticker+" and "+b.ticker+" pay for a shared service based on "+c.ticker+
        "’s approach? Compare one documented failure in each workflow against the current alternative. Stop if neither would switch.");
      candidates.push({score,entry:{signal,sources:[a.original,b.original,c.original],challenge,
        stage:challenge?.role==="contradiction"?"blocked":challenge?"compare_existing":"investigate",draft,question}});
    }
  }
  const leads:VentureLead[]=[];
  const groups=new Set<string>();
  for(const {entry} of candidates.sort((a,b)=>Number(!!b.entry.draft)-Number(!!a.entry.draft)||b.score-a.score)){
    const key=entry.sources.slice(0,2).map(s=>s.id).join("/");
    if(groups.has(key))continue;
    leads.push(entry);groups.add(key);
    if(leads.length>=6) break;
  }
  return VentureReview.parse({cutoff:book.cutoff,examined:book.evidence.length,leads,
    unmatchedDrafts:(book.drafts?.length??0)-leads.filter(l=>l.draft).length,
    verifiedDemand:null, verifiedProfit:null, executionAuthorityGranted:false});
}
