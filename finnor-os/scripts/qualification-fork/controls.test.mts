import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { InputTape, wire } from "./recorded-io.mjs";
import { durableJson, epoch, restoreSnapshot, sealSnapshot } from "./checkpoint.mjs";

test("an exact identity is required and unexpected calls poison the replay", t => {
  t.mock.timers.enable({ apis: ["Date"], now: epoch });
  const request = wire("POST", 8123, "/operations", '{"id":"x"}');
  const entry = { id: "submit", at: epoch, request };
  const valid = new InputTape([entry]);
  assert.equal(valid.take(request), entry);
  assert.equal(valid.finish(), 1);
  for (const attempt of [
    { ...request, target: "/operations?another=1" },
    { ...request, body: '{"id": "x"}' },
    { ...request, headers: { ...request.headers, authorization: "different actor" } },
  ]) {
    const unexpected = new InputTape([entry]);
    assert.throws(() => unexpected.take(attempt), /Missing exact recorded input/);
    assert.throws(() => unexpected.take(request), /Missing exact recorded input/);
    assert.throws(() => unexpected.finish(), /Missing exact recorded input/);
  }
  assert.throws(() => new InputTape([entry]).finish(), /were not consumed/);
  assert.throws(() => new InputTape([]).take(request), /end of tape/);
});

test("a late or missing recorded callback input cannot satisfy the tape", t => {
  t.mock.timers.enable({ apis: ["Date"], now: epoch });
  const request = wire("GET", 8123, "/operations/original-effect");
  const entry = { id: "readback", at: epoch, request };
  const tape = new InputTape([entry]);
  t.mock.timers.tick(1);
  assert.throws(() => tape.take(request), /Missing exact recorded input/);
});

test("restoring refuses edited fixture state, database files and environment", async () => {
  const root = await mkdtemp(join(tmpdir(), "qualification-checkpoint-control-"));
  try {
    const source = join(root, "source");
    await mkdir(join(source, "pg"), { recursive: true });
    const providerFile = join(source, "provider.json"), sample = join(source, "pg", "sample");
    await writeFile(sample, "same data");
    await durableJson(providerFile, { indications: 1 });
    const binding = { environment: "fixture", inputTape: "inputs" };
    const sealed = await sealSnapshot(source, {
      ...binding, clock: epoch, databaseIdentity: "postgres", state: "sql", boundary: {},
    });
    await assert.rejects(restoreSnapshot(source, join(root, "environment"), sealed.sha256,
      { ...binding, environment: "edited" }), /environment changed/);
    await assert.rejects(restoreSnapshot(source, join(root, "tape"), sealed.sha256,
      { ...binding, inputTape: "edited" }), /Input tape changed/);
    await durableJson(providerFile, { indications: 0 });
    await assert.rejects(restoreSnapshot(source, join(root, "provider"), sealed.sha256, binding),
      /Restored provider bytes differ/);
    await durableJson(providerFile, { indications: 1 });
    await writeFile(sample, "more data");
    await assert.rejects(restoreSnapshot(source, join(root, "postgres"), sealed.sha256, binding),
      /Restored PostgreSQL bytes differ/);
    await assert.rejects(restoreSnapshot(source, join(root, "exclusive"), sealed.sha256, binding, true),
      /Restored PostgreSQL bytes differ/);
    assert.equal(await readFile(sample, "utf8"), "more data");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a zero exit cannot substitute for missing qualification evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "qualification-evidence-control-"));
  try {
    const stub = join(root, "node");
    const output = join(root, "results");
    await writeFile(stub, `#!/usr/bin/env python3
import json
from pathlib import Path
import sys
out = Path(sys.argv[4])
if sys.argv[6] == "registration":
    (out / "registered-inputs.json").write_text(json.dumps({"inputs": {"cases": [{"id": "ordinary"}]}}))
    (out / "environment.json").write_text("{}")
if sys.argv[6] == "full":
    (out / "full-mode.json").write_text("{}")
    (out / "full-ordinary.json").write_text("{}")
`, { mode: 0o700 });
    const result = spawnSync("python3", [join(import.meta.dirname, "qualify.py"),
      "--runtime", "source", "--verify-only", "--node", stub, "--out", output], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(await readFile(join(output, "qualification.json"), "utf8"));
    assert.equal(report.measurement.phaseCpu.fork.exit, 0);
    assert.equal(report.verificationPassed, false);
    assert.deepEqual(report.missingEvidence, ["checkpoint.json", "fork-mode.json", "fork-ordinary.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
