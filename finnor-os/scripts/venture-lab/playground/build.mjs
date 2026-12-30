// Rebuild an offline single-file experience from the dated lab runs.
import {build} from "esbuild";
import {readFileSync as read, writeFileSync} from "node:fs";
import {join,dirname} from "node:path";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
const here=dirname(fileURLToPath(import.meta.url));
const [root,out]=process.argv.slice(2);
if(!root||!out)throw Error("Expected research directory and HTML output file");
const get=(file)=>JSON.parse(read(join(root,file+".json"),"utf8"));
const study=(file)=>JSON.parse(read(join(here,"../studies",file+".json"),"utf8"));
const text=(file)=>read(join(here,file),"utf8");
const digest=(data)=>createHash("sha256").update(data).digest("hex");
// The narrative and reviews belong to this run only. New runs require fresh review.
for (const [file,expected] of Object.entries(study("replay/checksums"))) {
  if (digest(read(join(root,file)))!==expected) throw Error("Study changed. Recheck the dated findings before publishing: "+file);
}
const lock=study("lock");
for(const [file,key] of [["ideas.json","ideas"],["disposition.json","decisions"],["design.md","plan"]])
  if(digest(text("../studies/"+file))!==lock[key])throw Error("Study file changed");
if(digest(read(join(root,"frozen.json")))!==lock.discovery)throw Error("Discovery changed");
const names=Object.fromEntries([...get("edgar/manifest"),...get("second/manifest")].filter(s=>s.company).map(s=>[s.ticker,s.company]));
function compact(suffix){
  const x=get("standby"+suffix);
  return {history:x.rows.map(r=>({caps:r.tests[0].reserved,weights:r.tests.map(t=>t.actual)})),
    test:get("redesign"+suffix),url:x.url,original:[x.individual,x.together,x.reduced]};
}
const {curves}=get("hotel"),{inputs,metros,sources}=get("capital");
const unseen=read(join(root,"unseen.jsonl"),"utf8").trim().split("\n").map(s=>JSON.parse(s));
const fresh=get("new");
if(unseen[0].input!==digest(read(join(root,"new.json"))) || unseen.length!==4 ||
    unseen.slice(1).some((s,i)=>s.id!==fresh.candidates[i].id))throw Error("Missing or mismatched second run");
const offers=read(join(root,"offers.jsonl"),"utf8").trim().split("\n").map(s=>JSON.parse(s));
if(offers[0].input!==unseen[0].input || offers.length!==4 || offers[0].mode!=="offers") throw Error("Missing revised run");
if(digest(read(join(root,"market-lock.json")))!==text("../studies/markets.sha256").trim())throw Error("Market lock changed");
if(digest(read(join(root,"bundle-lock.json")))!==text("../studies/bundles.sha256").trim())throw Error("Offer shortlist changed");
const purchases=get("purchases");
for(const rows of Object.values(purchases))for(const row of rows)delete row.ocid;
const data={purchases,context:get("context-check"),markets:get("markets"),ground:get("ground"),offers:offers.slice(1),affiliations:study("affiliations"),ideas:study("ideas"),archive:study("disposition"),sample:study("observations"),
  discovery:get("frozen"),audit:get("audit"),paper:compact(""),mixed:compact("-mgp"),names,
  curves,inputs,metros,sources,fresh,unseen:unseen.slice(1)};
const js=await build({entryPoints:[join(here,"app.js")],bundle:true,minify:true,write:false,
  target:"es2020",platform:"browser",charset:"ascii",legalComments:"inline",
  define:{SNAPSHOT:JSON.stringify(data)}});
const licence=text("../../../node_modules/zod/LICENSE").replaceAll("\r\n","\n");
const script=("/*! Zod\n"+licence+"*/\n"+js.outputFiles[0].text).replace(/<\/script/gi,"<\\/script");
const hash=createHash("sha256").update(script).digest("base64");
const output=text("studio.html").replace("@HASH@",hash).replace("@STYLE@",()=>text("studio.css")).replace("@APP@",()=>script);
writeFileSync(out,output);
console.log("Built",Buffer.byteLength(output),"bytes",digest(output));
