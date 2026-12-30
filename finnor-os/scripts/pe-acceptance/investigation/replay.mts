/** Run in the disposable Employee Desk fixture only. No oracle, issuer IDs, network provider or production data. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { assess, requestSchema } from "../../../packages/private-equity/src/investigation/index";
import { isDeepStrictEqual } from "node:util";

const [directory, fixturePath] = process.argv.slice(2);
if (!directory || !fixturePath || existsSync(join(directory, "2018-outcomes.json")) || existsSync(join(directory,"locked.json")))
  throw Error("Supply a fresh frozen directory and the disposable fixture key");
const read = (file: string) => readFileSync(join(directory, file));
const digest = (file: string) => createHash("sha256").update(read(file)).digest("hex");
const save = (file: string, data: unknown) => writeFileSync(join(directory, file), JSON.stringify(data), {flag: "wx"});
const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
const workId = fixture.expected[0].workId;
const login = await fetch("http://127.0.0.1:4592/auth/v1/token?grant_type=password", {
  method: "POST", body: JSON.stringify({email: "employee@desk-fixture.invalid", password: "disposable-employee-desk"}),
});
if (fixture.applicationRole !== "finnor_app" || !login.ok || !/^[a-f0-9-]{36}$/.test(workId)) throw Error("Use the signed desk fixture");
const headers = {authorization: "Bearer " + (await login.json()).access_token, "content-type": "application/json"};
const rows = JSON.parse(read("2018-inputs.json").toString());
if (digest("2018-inputs.json") !== "f90a29573de4391c8e9c3d4900cb6da626a678596b773fb96c77f7f757eedf16" ||
    digest("model.json") !== createHash("sha256").update(readFileSync(new URL("../../../packages/private-equity/src/investigation/cash-calibration.json",import.meta.url))).digest("hex"))
  throw Error("Check the source cut and fitted model");
const predictions = [];
for (const row of rows) {
  const input = { mode:"scenario", statement: {yearEnd:"2017-12-31", facts:row.facts} };
  const start = performance.now();
  const report = assess(requestSchema.parse(input), [], "2018-04-01T04:00:00.000Z");
  const ms = performance.now() - start;
  const signed = performance.now();
  const response = await fetch("http://127.0.0.1:4591/api/works/" + workId + "/investigation", {
    method: "POST", headers, body: JSON.stringify(input), signal: AbortSignal.timeout(20000),
  });
  const answer = await response.json();
  if (!response.ok || answer.workId !== workId || !isDeepStrictEqual({ ...report, cutoff: answer.report.cutoff }, answer.report)
    || answer.report.pins.length || answer.report.executionAuthorityGranted) throw Error("Work mismatch on " + row.case + " HTTP " + response.status);
  const {probability, wc, cashGap} = answer.report.screen;
  predictions.push({case: row.case, p: probability, wc, cashGap, ms, workMs: performance.now() - signed});
}
save("candidate.json", predictions);
const files = ["2018-inputs.json","2018-custody.json","reserve.json","model.json","baseline.json","candidate.json","cv.json"];
const lock = { files: Object.fromEntries(files.map(file => [file,digest(file)])), cutoff: "2018-04-01T00:00:00-04:00",
  deadlineMs:1000, externalSpendLimitUsd:0, threshold:0.2, missedCost:4, falseAlarmCost:1, count:predictions.length };
save("locked.json",lock);
console.log(JSON.stringify(lock));
console.log("Predictions locked",digest("locked.json"));
