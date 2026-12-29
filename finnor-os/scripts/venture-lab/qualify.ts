// Remain conservative when repeated text or a documented affiliation
// invalidates a link. Preserve the original population and every reason.
import { repeatsDisclosure } from "../../packages/orchestration/src/venture-discovery";
import type { VentureSource } from "../../packages/shared-types/src/venture-discovery";

type Affiliation = {issuers: string[]; date: string; explanation: string; url: string};
type Report = {cutoff:string; candidates: {id:string; evidence: VentureSource[]}[]};
export function qualify(report:Report, groups:Affiliation[]) {
  const owner = new Map<string,string>();
  for(const g of groups) {
    if(g.date>report.cutoff)continue;
    const ids=new Set(g.issuers.map(id=>owner.get(id)??id));
    const key=g.issuers[0]!;
    for(const [id,parent] of owner)if(ids.has(parent))owner.set(id,key);
    for(const id of g.issuers)owner.set(id,key);
  }
  return report.candidates.map(({id,evidence})=>{
    const [a,b,c]=evidence;
    if(!a || !b || !c || a.role!=="constraint" || b.role!=="constraint" || c.role!=="asset" ||
      evidence.some(s=>s.date>report.cutoff))throw Error("Invalid disclosure triple");
    const reasons:string[]=[];
    const sources=[a,b,c].map(s=>({...s,issuer:owner.get(s.issuer)??s.issuer}));
    if(new Set(sources.map(s=>s.issuer)).size<3)reasons.push("Linked companies");
    if(repeatsDisclosure(a.text,b.text))reasons.push("Closely repeated language");
    return {id,reasons,sources};
  });
}
