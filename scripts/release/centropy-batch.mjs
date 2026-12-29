// Read-only discovery by default. Only --prepare <batch> <new-directory>
// creates a checkout. No shell interpolation, branch updates or publication.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../../", import.meta.url));
const run = "centropy/seven-r3/";
const acceptedBase = "bfb1dc42ac00f6c2f2dab5774f50c9ef23b3bbee";
const ids = ["01", "02", "03", "04", "05", "06", "07"];
const order = ["05", "06", "02", "01", "04", "03", "07"];
function git(args, cwd = root, input) {
  return execFileSync("git", args, { cwd, input, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trim();
}

function refs() {
  const remote = git(["remote", "get-url", "origin"]);
  assert.match(remote, /^(?:https:\/\/github\.com\/|git@github\.com:)parammm390\/finnor-ai(?:\.git)?$/i);
  const prefix = "refs/heads/";
  const data = git(["ls-remote", "--heads", "origin", prefix + "main", prefix + run + "*"]);
  return Object.fromEntries(data.split("\n").map(line => {
    const [sha, name] = line.split("\t");
    assert.match(sha, /^[a-f0-9]{40}$/);
    return [name.slice(prefix.length), sha];
  }));
}

function pin() {
  const remote = refs(), base = remote[run + "base"];
  assert(base && remote.main, "The shared base and main must be readable");
  assert.equal(base, acceptedBase, "The shared base moved. Inspect before continuing");
  const heads = ids.map(id => remote[run + id] ?? null);
  git(["fetch", "--no-tags", "--no-write-fetch-head", "origin", ...new Set([base, remote.main, ...heads.filter(Boolean)])]);
  const ready = [], missing = [], handoffs = {};
  for (const [i, sha] of heads.entries()) {
    const id = ids[i];
    if (!sha || sha === base) { missing.push(id); continue; }
    const body = git(["show", "-s", "--format=%B", sha]);
    const trailers = git(["interpret-trailers", "--parse"], root, body + "\n").split("\n")
      .filter(line => /^Centropy-Ready:/i.test(line));
    if (trailers.length !== 1 || trailers[0] !== "Centropy-Ready: seven-r3/" + id) { missing.push(id); continue; }
    try {
      git(["merge-base", "--is-ancestor", base, sha]);
    } catch (error) {
      if (error.status !== 1) throw error;
      missing.push(id);
      continue;
    }
    ready.push(id);
    handoffs[id] = { body, changes: git(["diff", "--no-ext-diff", "--stat", base, sha]) };
  }
  const batch = missing.length ? null : createHash("sha256").update(heads.join("\n") + "\n").digest("hex").slice(0,16);
  const review = batch && run + "integration-" + batch;
  const winner = review && remote[review] || null;
  if (winner) git(["fetch","--no-tags","--no-write-fetch-head","origin",winner]);
  return { base, main: remote.main, drift: remote.main !== base, heads, ready, missing, batch, review, winner, handoffs };
}

function checkPins(pins) {
  const current = refs();
  assert.equal(current[run + "base"], pins.base);
  assert.equal(current.main, pins.main, "main changed during review");
  assert.deepEqual(ids.map(id => current[run + id] ?? null), pins.heads, "Head changed, repin and repeat");
  if (pins.review) assert.equal(current[pins.review] ?? null, pins.winner, "A candidate appeared, inspect it");
}

function prepare(pins, directory) {
  const destination = resolve(directory);
  assert(!existsSync(destination), "Use a new worktree path");
  git(["worktree", "add", "--detach", destination, pins.winner || pins.base]);
  if (!pins.winner) {
    for (const id of order) {
      const sha = pins.heads[ids.indexOf(id)];
      // Stop on a conflict. Resolve semantics in this worktree and resume
      // the remaining merges from the printed immutable list.
      git(["merge", "--no-ff", "-m", "Integrate reviewed contribution " + id, sha], destination);
    }
  }
  for (const sha of pins.heads) git(["merge-base", "--is-ancestor", sha, "HEAD"], destination);
  checkPins(pins);
  console.log(JSON.stringify({ destination, candidate: git(["rev-parse", "HEAD"], destination), independentReview: "required" }));
}

// Keep the real authenticated tests together. A Vitest suite that silently
// skips without its disposable services is never a successful replay.
function replay(combined = false) {
  const cwd = join(root,"finnor-os");
  for (const name of ["DATABASE_URL", "REDIS_URL", ...(process.env.ADMIN_DATABASE_URL ? ["ADMIN_DATABASE_URL"] : [])]) {
    const url = new URL(process.env[name]);
    assert(["localhost","127.0.0.1","[::1]"].includes(url.hostname) && !url.search, "Disposable loopback services only");
  }
  const titles = [
    "advertises and executes the authenticated employee", "advances the signed portfolio", "answers an executive follow-up",
    "keeps a fiscal mandate", "enforces a signed selective freeze", "replans the capacity reversal",
    "withdraws a completed mandate", "resolves a missing calendar", "keeps an unassignable investigation",
    "resolves an unselected portfolio", "retires a queued investigation", "joins concurrent exposure checks", "rechecks a scarce option",
    "transfers a reserved check", "derives a scheduling question",
  ];
  if (combined) titles.push(
    "reprices a firm invoice", "protects a refusal outlet", "reconsiders a joint run", "blind queue split", "omitted requests", "early noise", "expires without a new revision",
    "finds recurring repairs", "learns a conditional cost", "meters raw transfer", "binds separate reporting",
    "retains the bank evidence duty", "discharges a verified prior task", "keeps an unmet explicit criterion",
    "withdraws a closed gain", "reopens a reviewed calculation",
  );
  const initial = git(["rev-parse","HEAD"]);
  const modified = Boolean(git(["status","--porcelain"]));
  const out = mkdtempSync(join(tmpdir(),"centropy-replay-"));
  const file = join(out,"checks.json");
  execFileSync(join(cwd,"node_modules/.bin/vitest"), ["run","tests/integration/pe-objective-world-scope.test.ts",
    "-t",titles.join("|"),"--maxWorkers=1","--reporter=default","--reporter=json","--outputFile.json=" + file],
  { cwd, stdio: "inherit", env: { ...process.env, FINNOR_PE_OBJECTIVE_EVIDENCE_DIR: out } });
  const results = JSON.parse(readFileSync(file,"utf8")).testResults.flatMap(s => s.assertionResults);
  for (const title of titles) assert(results.some(r => r.title.includes(title) && r.status === "passed"), "Missing signed test " + title);
  for (const title of titles) {
    const matches = results.filter(r => r.title.includes(title));
    assert(matches.every(r => r.status === "passed"), "Incomplete coverage for " + title);
    const variants = ["learns a conditional cost", "binds separate reporting", "omitted requests", "blind queue split"];
    assert.equal(matches.length, variants.includes(title) ? 2 : 1, "Unexpected replay coverage for " + title);
  }
  assert.equal(git(["rev-parse","HEAD"]), initial, "The checkout changed during verification");
  if (combined) assert.equal(git(["status","--porcelain"]), "", "The candidate changed during verification");
  console.log(JSON.stringify({ privateEvidence: out, revision: initial, modified, combined, independentReview: "required" }));
}

const [mode, expected, destination] = process.argv.slice(2);
if (mode === "--replay") {
  replay();
} else {
  assert(mode === undefined || mode === "--prepare" || mode === "--verify");
  const pins = pin();
  console.log(JSON.stringify(pins,null,2));
  checkPins(pins);
  if (mode) {
    assert(pins.batch && expected === pins.batch, "All seven trailers and an exact reviewed batch are required");
    if (mode === "--prepare") prepare(pins, destination);
    else {
      assert.equal(git(["status","--porcelain"]), "", "Use a clean candidate checkout");
      for (const sha of pins.heads) git(["merge-base", "--is-ancestor", sha, "HEAD"]);
      if (pins.winner) assert.equal(git(["rev-parse","HEAD"]), pins.winner);
      replay(true);
      checkPins(pins);
    }
  }
}
