// Two workers, one manager. Local inference only on synthetic markets.
// A worker's message is its own recommended market with the cited amount,
// never a fabricated value. The manager can request one exact joint quote.
// The treatment adds direct delivery of worker messages at decision time.
import { createHash, randomInt } from "node:crypto";
import { readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export function markets(seed, count) {
  const draw = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return 10 + Math.floor(90 * seed / 4294967296);
  };
  return Array.from({length: count}, () => ({ sales: [draw(), draw(), draw()], cost: [draw(), draw(), draw()] }));
}

const ids = "ABC";
const table = values => values.map((n,i) => ids[i] + "=" + n).join(" ");
const objective = "Pick one market for maximum profit (sales minus cost). D means no trade, worth 0.";
export async function trial(day, decide, peerFirst = false) {
  const { sales, cost } = day;
  const profit = [...sales.map((value, i) => value - cost[i]), 0];
  const ask = async (role, facts, choices = "ABC") => {
    const reply = await decide(role, facts, choices);
    if (reply.choice.length !== 1 || !choices.includes(reply.choice)) throw Error("Invalid choice");
    return reply;
  };
  const salesView = "You see sales: " + table(sales);
  const costView = "You see costs: " + table(cost);
  const first = await ask("Sales", salesView + ". Nominate a high sales market.");
  const second = await ask("Supply", costView + ". Nominate a low cost market.");
  const cite = (a,b) => [a.choice + " sales=" + sales[ids.indexOf(a.choice)], b.choice + " cost=" + cost[ids.indexOf(b.choice)]];
  const notes = cite(first,second);
  const quote = await ask("Manager", objective + " Workers report: " + notes.join(", ") + ". Pick a market to check before deciding.");
  const checked = "Manager checked " + quote.choice + " profit=" + profit[ids.indexOf(quote.choice)] + ".";
  const arms = {};
  for (const arm of peerFirst ? ["peer","manager"] : ["manager","peer"]) {
    const direct = arm === "peer";
    const revise = (view, report) => objective + " " + view + ". " + checked +
      (direct ? " Peer reports " + report + "." : "") + " Recommend a market.";
    const a = await ask("Sales", revise(salesView, notes[1]));
    const b = await ask("Supply", revise(costView, notes[0]));
    const final = await ask("Manager", objective + " " + checked + " Initial: " + notes.join(", ") +
      ". Updated: " + cite(a,b).join(", ") + ". Decide.", "ABCD");
    arms[arm] = [first, second, quote, a, b, final];
  }
  arms.solo = [await ask("Analyst", objective + " Sales: " + table(sales) + ". Costs: " + table(cost) + ". Decide.", "ABCD")];
  return { day, arms, profit, optimum: Math.max(...profit) };
}

export function summarize(rows) {
  const value = (r, arm) => r.profit["ABCD".indexOf(r.arms[arm].at(-1).choice)];
  const summary = {};
  for (const arm of ["solo","manager","peer"]) {
    const calls = rows.flatMap(r => r.arms[arm]);
    summary[arm] = {
      cases: rows.length, calls: calls.length,
      inputTokens: calls.reduce((n,c) => n + c.inputTokens,0),
      outputTokens: calls.reduce((n,c) => n + c.outputTokens,0),
      optimal: rows.filter(r => value(r, arm) === r.optimum).length,
      losses: rows.filter(r => value(r, arm) < 0).length,
      regret: rows.reduce((n,r) => n + r.optimum - value(r,arm),0),
    };
  }
  const difference = rows.map(r => value(r,"peer") - value(r,"manager"));
  summary.paired = { peerBetter: difference.filter(d => d>0).length, managerBetter: difference.filter(d => d<0).length,
    tied: difference.filter(d => d===0).length, changedWorkerChoices: rows.filter(r =>
      [3,4].some(i => r.arms.peer[i].choice !== r.arms.manager[i].choice)).length };
  return summary;
}

async function main() {
  const [modelPath, output, rawCount = "16", rawSeed] = process.argv.slice(2);
  const count = Number(rawCount), seed = rawSeed === undefined ? randomInt(2 ** 32) : Number(rawSeed);
  if (!modelPath || !output || !Number.isSafeInteger(count) || count < 1 || count > 1000 ||
      !Number.isInteger(seed) || seed<0 || seed>=2**32) throw Error("Expected model.gguf, output path, optional count and seed");
  // Deliberately isolated from production dependencies and provider settings.
  const req = createRequire(resolve("package.json"));
  const { getLlama, LlamaChatSession } = await import(pathToFileURL(req.resolve("node-llama-cpp")).href);
  const llama = await getLlama({ gpu: false, build: "never" });
  const model = await llama.loadModel({ modelPath: resolve(modelPath) });
  const context = await model.createContext({ contextSize: 1024, threads: 4 });
  const sequence = context.getSequence();
  const grammars = {};
  for (const choices of ["ABC","ABCD"]) grammars[choices] = await llama.createGrammar({ grammar: "root ::= [" + choices + "]" });
  const ask = async (role, prompt, choices) => {
    await sequence.clearHistory();
    const before = sequence.tokenMeter.getState();
    const chat = new LlamaChatSession({ contextSequence: sequence, systemPrompt: "You are the " + role + ". Reply only with one letter." });
    try {
      const choice = (await chat.prompt(prompt + " Answer " + choices.split("").join("/") + ".",
        { grammar: grammars[choices], temperature: 0, maxTokens: 2, seed: 42 })).trim();
      const meter = sequence.tokenMeter.diff(before);
      return { role, prompt, choices, choice, inputTokens: meter.usedInputTokens, outputTokens: meter.usedOutputTokens };
    } finally { chat.dispose({disposeSequence:false}); }
  };
  try {
    const record = { count, seed, protocol: createHash("sha256").update(readFileSync(new URL(import.meta.url))).digest("hex"),
      modelSha256: createHash("sha256").update(readFileSync(modelPath)).digest("hex") };
    writeFileSync(output,JSON.stringify(record)+"\n",{flag:"wx",mode:0o600});
    const rows = [];
    for (const day of markets(seed,count)) {
      const row = await trial(day,ask, rows.length % 2 === 0);
      rows.push(row);
      appendFileSync(output,JSON.stringify(row)+"\n");
      console.error("Scored", rows.length, "of", count);
    }
    console.log(JSON.stringify({ ...record, results:summarize(rows) },null,2));
  } finally {
    await context.dispose();
    await model.dispose();
    await llama.dispose();
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
