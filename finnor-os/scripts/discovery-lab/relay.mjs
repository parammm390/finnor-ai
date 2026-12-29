// File handoffs for fresh, context-isolated model calls, using synthetic
// cases only. This validates packet boundaries, not OS process isolation.
// Never give a participant the key, other files or a prior participant's chat.
import { readFileSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomInt, createHash } from "node:crypto";

const [stage, dir] = process.argv.slice(2);
const read = name => JSON.parse(readFileSync(join(dir,name+".json"),"utf8"));
const write = (name, data) => writeFileSync(join(dir,name+".json"),JSON.stringify(data,null,2)+"\n",{flag:"wx",mode:0o600});
const cases = read("cases");
const columns = ["odd","even"];
const arms = ["direct","broker"];
const check = (name, limit) => {
  const rows = read(name);
  if (!Array.isArray(rows) || rows.length !== cases.length) throw Error("Incomplete population in "+name);
  return cases.map(({id}) => {
    const row = rows.find(row => row.id === id);
    if (typeof row?.answer !== "string" || !row.answer.trim() || row.answer.trim().split(/\s+/).length > limit)
      throw Error("Missing or over-budget answer in "+name+" "+id);
    return row.answer;
  });
};
const firstPass = () => {
  const a = check("first-odd",55), b = check("first-even",55);
  return cases.map(({id},i) => ({id,a:a[i],b:b[i]}));
};
if (stage === "split") {
  for (const [i,name] of columns.entries()) write(name,cases.map(({id,records}) => {
    const lines = records.split("\n");
    if (lines.length !== 5) throw Error("Expected five rows");
    return {id, records:lines.filter((_,n) => n%2===i).join("\n")};
  }));
} else if (stage === "brief") {
  write("reports",firstPass());
} else if (stage === "route") {
  const brief = check("brief",55);
  for (const [index,name] of columns.entries()) {
    const packet = read(name);
    for (const arm of arms) write(arm+"-"+name,firstPass().map(({id,a,b},i) => ({
      id, records:packet[i].records, own:index ? b : a, message:arm==="broker" ? brief[i] : index ? a : b,
    })));
  }
} else if (stage === "combine") {
  for (const arm of arms) {
    const [a,b] = columns.map(name => check("revised-"+arm+"-"+name,65));
    write("ready-"+arm,firstPass().map((row,i) => ({...row,updateA:a[i],updateB:b[i]})));
  }
} else if (stage === "blind") {
  const sha = file => createHash("sha256").update(readFileSync(join(dir,file))).digest("hex");
  const [meta,...raw] = readFileSync(join(dir,"answers.jsonl"),"utf8").trim().split("\n").map(s=>JSON.parse(s));
  if (meta.cases !== sha("cases.json") || raw.length !== cases.length) throw Error("Incomplete model run");
  const outputs = { small: cases.map(({id}) => raw.find(x=>x.id===id).answer),
    solo: check("reference",115), direct: check("final-direct",115), broker: check("final-broker",115) };
  const key = {};
  write("batches",cases.map(({id},i) => {
    const names = Object.keys(outputs);
    for (let j=names.length-1;j>0;--j) {
      const k=randomInt(j+1);
      [names[j],names[k]]=[names[k],names[j]];
    }
    key[id] = names;
    return {id,answers:names.map(n=>outputs[n][i])};
  }));
  write("mapping", {cases:sha("cases.json"),rubric:sha("rubric.json"),batches:sha("batches.json"),key});
} else throw Error("Expected split, brief, route, combine or blind and a fresh experiment directory");
