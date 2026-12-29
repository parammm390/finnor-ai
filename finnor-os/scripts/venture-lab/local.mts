// Optional isolated CPU demonstration with public filings, no key or tools.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { invent } from "./invent";
import { grammarShape, proposeOffer } from "./offers";
import { qualify } from "./qualify";
import { fileURLToPath } from "node:url";
const [weights,study,output,limit="1",start]=process.argv.slice(2);
if (!weights || !study || !output || !Number.isSafeInteger(+limit) || +limit<1 || +limit>24) throw Error("Expected GGUF file, discovery file, output and optional limit");
const corpus=readFileSync(study);
const {candidates,cutoff}=JSON.parse(corpus.toString());
const mode=start!==undefined;
if(mode&&(!Number.isSafeInteger(+start)||+start<1||+start>candidates.length))throw Error("Invalid starting rank");
const sequenceOfLeads=mode ? qualify({cutoff,candidates},JSON.parse(readFileSync(
  fileURLToPath(new URL("./studies/affiliations.json",import.meta.url)),"utf8"))).slice(+start-1).filter(c=>!c.reasons.length) : candidates;
if(sequenceOfLeads.length<+limit)throw Error("Not enough eligible matches");
const req=createRequire(resolve("package.json"));
const {getLlama,LlamaChatSession}=await import(pathToFileURL(req.resolve("node-llama-cpp")).href);
const llama=await getLlama({gpu:false,build:"never"});
const model=await llama.loadModel({modelPath:resolve(weights)});
const context=await model.createContext({contextSize:2048,threads:3});
try{
  const sequence=context.getSequence();
  const digest=(data:Buffer)=>createHash("sha256").update(data).digest("hex");
  writeFileSync(output,JSON.stringify({model:digest(readFileSync(weights)),input:digest(corpus),requested:+limit,...(mode?{start:+start,mode:"offers"}:{})})+"\n",{flag:"wx",mode:0o600});
  const grammar=await llama.createGrammarForJsonSchema(mode?grammarShape:{type:"object",properties:Object.fromEntries(
    "title market buyer problem product transfer alternative model experiment stop".split(" ").map(k=>[k,{type:"string"}]))});
  for(const lead of sequenceOfLeads.slice(0,+limit)){
    await sequence.clearHistory();
    const modelCall={complete:async (opts:Parameters<Parameters<typeof invent>[2]["complete"]>[0])=>{
      const chat=new LlamaChatSession({contextSequence:sequence,systemPrompt:opts.system});
      try{return await chat.prompt(opts.user,{grammar,temperature:0,seed:42,maxTokens:opts.maxOutputTokens})}
      finally{chat.dispose({disposeSequence:false})}
    }};
    const result=mode?await proposeOffer(cutoff,lead,modelCall):await invent(cutoff,lead.evidence.slice(0,3),modelCall);
    appendFileSync(output,JSON.stringify({id:lead.id,...result})+"\n");
    console.log(lead.id,result.status);
  }
} finally{await context.dispose();await model.dispose();await llama.dispose()}
