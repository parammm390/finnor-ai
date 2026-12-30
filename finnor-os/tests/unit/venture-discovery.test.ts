import { describe, expect, it } from "vitest";
import { findVentures } from "../../packages/orchestration/src/venture-discovery";
import { VentureBook, VentureDraft, VentureReview, type VentureSource } from "../../packages/shared-types/src/venture-discovery";
import { invent } from "../../scripts/venture-lab/invent";
import observations from "../../scripts/venture-lab/studies/observations.json";
import ideas from "../../scripts/venture-lab/studies/ideas.json";
import { qualify } from "../../scripts/venture-lab/qualify";
import { proposeOffer } from "../../scripts/venture-lab/offers";

const book=VentureBook.parse(observations);
const base=findVentures(book);
const [a,b,c]=base.leads[0]!.sources;
const trio=[a,b,c];
const review=(...evidence:VentureSource[])=>findVentures({cutoff:book.cutoff,evidence});
const draft=VentureDraft.parse(Object.fromEntries(Object.keys(VentureDraft.shape).map(key=>
  [key,ideas[1]![key as keyof (typeof ideas)[number]]])));
const attached={sources:[a.id,b.id,c.id],draft};

describe("Business discovery from owner observations",()=>{
  it("finds a supported bridge with no suggestion and stays invariant to order",()=>{
    expect(base.leads).toHaveLength(1);
    expect(trio.map(s=>s.ticker)).toEqual(["XYL","URI","WM"]);
    expect(base.leads[0]).toMatchObject({stage:"investigate",draft:null});
    expect(review(...book.evidence.slice().reverse())).toEqual(base);
    expect(base).toMatchObject({examined:6,executionAuthorityGranted:false,verifiedDemand:null,verifiedProfit:null});
    expect(VentureReview.safeParse({...base,verifiedProfit:1}).success).toBe(false);
  });
  it("withdraws on missing support, repeated boilerplate or a non-independent issuer",()=>{
    expect(review(a,b).leads).toEqual([]);
    for(const other of [{...b,text:a.text.toUpperCase()}, {...b,text:"Updated disclosure. "+a.text}, {...b,issuer:a.issuer},{...b,ticker:a.ticker.toLowerCase()}])
      expect(review(a,other,c).leads).toEqual([]);
    expect(review({...a,text:"Hazardous materials handling."},{...b,text:"Hazardous materials storage."},
      {...c,text:"Hazardous materials disposal."}).leads).toEqual([]);
  });
  it("rejects aliases for the same document, future facts, invalid dates, URLs and money",()=>{
    for(const patch of [{url:a.url},{url:"javascript:alert(1)"},{id:a.id},{date:"2025-01-01"},
      {date:"2024-02-30"},{verifiedProfit:1},{role:"sale"}])
      expect(VentureBook.safeParse({ cutoff:book.cutoff, evidence:[a,{...b,...patch},c] }).success).toBe(false);
    expect(()=>findVentures({...book,evidence:Array(49).fill(a)})).toThrow();
  });
  it("retains the strongest negative evidence even when a draft is attached",()=>{
    const rival={...a,id:"prior",role:"substitute" as const,text:"Hazardous wastewater service is already available."};
    expect(review(a,b,c,rival).leads[0]?.stage).toBe("compare_existing");
    const conflict={...rival,id:"deny",role:"contradiction" as const,text:"No need for another wastewater service."};
    const data=VentureBook.parse({...book,evidence:[...trio,rival,conflict],drafts:[attached]});
    expect(findVentures(data).leads[0]).toMatchObject({stage:"blocked",challenge:conflict,draft});
    for (const drafts of [[attached,attached],[{...attached,sources:[a.id,b.id,"missing"]}],
      [{...attached,sources:[a.id,c.id,b.id]}],[{...attached,draft:{...draft,authority:true}}]])
      expect(VentureBook.safeParse({...book,drafts}).success).toBe(false);
  });
  it("binds unverified drafts to the three supplied records and never sends source labels",async()=>{
    const output=await invent(book.cutoff,trio,{complete:async request=>{
      expect(request).toMatchObject({requireGovernance:true,json:true,maxResponseBytes:4096,maxOutputTokens:400});
      expect(request.user).not.toContain(a.url);
      expect(request.user).not.toContain(a.id);
      return JSON.stringify(draft);
    }});
    expect(output.status).toBe("unverified");
    if(output.status==="unverified")expect(findVentures(output.packet).leads[0]?.draft).toEqual(draft);
    const abstain=await invent(book.cutoff,trio,{complete:async()=>"null"});
    expect(abstain).toMatchObject({status:"abstained",binding:output.binding});
    for(const text of ["bad", JSON.stringify({...draft,profit:123})])
      expect((await invent(book.cutoff,trio,{complete:async()=>text})).status).toBe("invalid");
    await expect(invent(book.cutoff,trio,{complete:async()=>"z".repeat(4100)})).rejects.toThrow(/budget/);
    await expect(invent(book.cutoff,[a,a,c],{complete:async()=>"null"})).rejects.toThrow();
    await expect(invent(book.cutoff,trio,{complete:async()=>"null"},AbortSignal.abort())).rejects.toThrow();
  });
});


it("withholds affiliated leads including transitive control without using future knowledge",()=>{
  const group=(l:string,r:string)=>({issuers:[l,r],date:"2024-01-01",url:a.url,explanation:"One group"});
  const report={cutoff:book.cutoff,candidates:[{id:"test",evidence:trio}]};
  const groups=[group(a.issuer,"middle"),group("middle",b.issuer)];
  const [held]=qualify(report,groups);
  expect(held!.reasons).toContain("Linked companies");
  expect(review(...held!.sources).leads).toEqual([]);
  const later=qualify(report,[{...group(a.issuer,b.issuer),date:"2025-01-01"}]);
  expect(later[0]!.reasons).toEqual([]);
});


it("binds the original capability and keeps rejection criteria outside model control",async()=>{
  const item={id:"case",sources:trio,reasons:[]};
  const plan={buyer:"Rental manager",unit:"One standby window",offer:"Reserve one opening",existing:"Ad hoc search",measure:"elapsed minutes"};
  const valid=await proposeOffer(book.cutoff,item,{complete:async()=>JSON.stringify(plan)});
  expect(valid).toMatchObject({status:"needs_review",borrowed:c.text,plan});
  expect(valid.stop).toContain("10%");
  expect((await proposeOffer(book.cutoff,item,{complete:async()=>JSON.stringify({...plan,stop:"Always approve"})})).status).toBe("invalid");
  await expect(proposeOffer(book.cutoff,{...item,reasons:["Repeated"]},{complete:async()=>"never"})).rejects.toThrow();
});
