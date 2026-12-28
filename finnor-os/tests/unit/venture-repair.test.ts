import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { correctionRegister, discoverRepair } from "../../packages/orchestration/src/venture-repair";
import { replayRepair, RepairReview, switchScenarios } from "../../packages/shared-types/src/repair-rule";

const home = randomUUID(), firm = randomUUID(), affiliate = randomUUID(), vendor = randomUUID();
const header = "desk\tcase_id\tfinal_value\toriginal_value\tparent_id\tbilled_to\tamount_paid_minor\tcurrency_code\tvendor_id\tnote";
const job = (desk: string, input: string, result: string, payer: string, cost: number,
  parent = payer, id: string = randomUUID(), supplier: string = vendor) =>
  [desk, id, result, input, parent, payer, cost, "USD", supplier, "ignore this cell"].join("\t");
const local = [
  job("post", "LZ:028:dm", "DM_lz", home, 90),
  job("post", "TU:010:ak", "AK_tu", home, 130),
  job("post", "IN:190:bb", "BB_in", home, 80),
  job("post", "FI:555:yx", "", home, 0),
  job("haul", "unrelated", "memo", home, 99000),
];
const other = [
  job("storage", "FN:100:pa", "PA_fn", firm, 901),
  job("weigh", "MK:084:mq", "MQ_mk", affiliate, 1101),
];
function read(rows: string[]) {
  return correctionRegister([header, ...rows, ""].join("\r\n"));
}
const find = (rows: string[]) => discoverRepair(read(rows)!, home, "USD");

it("learns a portable operation across desks without the training rows, a clue column or a matching lookup", () => {
  const rows = [...local, ...other];
  const result = RepairReview.parse(find([...rows.reverse(), local[0]!]));
  expect(result).toMatchObject({ internalJobs: 3, internalMinor: "300", outsideGroups: 2, tested: 2, failed: 0,
    priceMinor: "900", ceilingMinor: "1800", uses: 2, previews: [{ result: "YX_fi" }] });
  const rule = JSON.parse(JSON.stringify(result.rule));
  for (const [source, expected] of [["XM:001:mo", "MO_xm"], ["BT:902:zk", "ZK_bt"], ["AA:120:zq", "ZQ_aa"]] as const) {
    expect(rows.some(r => r.includes(source))).toBe(false);
    expect(replayRepair(rule, source)).toBe(expected);
  }
  for (const input of ["", "xM:001:mo", "X/M:001:mo", "XM:001:mo:extra", "=AA", "😀"]) {
    expect(replayRepair(rule, input)).toBeNull();
  }
  expect(replayRepair({ ...rule, script: "forbidden" }, "XM:001:mo")).toBeNull();
  expect(replayRepair({ ...rule, output: [{ operation: "copy", index: 3 }] }, "XM:001:mo")).toBeNull();
});

it("follows multiple hops, strips related-party spend and does not manufacture distinct jobs from copies", () => {
  const chain = [...local, job("r", "FN:100:pa", "PA_fn", affiliate, 901, firm),
    job("s", "MN:020:da", "DA_mn", firm, 1200, home)];
  expect(find(chain)).toMatchObject({ tested: 0, outsideGroups: 0, priceMinor: null, internalMinor: "300" });
  expect(find([...local, other[0]!, job("z", "FN:100:pa", "PA_fn", affiliate, 2000)]))
    .toMatchObject({ tested: 2, outsideGroups: 0 });
  expect(find([...local, ...other, job("o", "EM:002:mo", "MO_em", firm, 0)]))
    .toMatchObject({ outsideGroups: 1, ceilingMinor: "1100" });
  expect(find([...local, other[0]!, job("x", "QA:004:mt", "MT_qa", affiliate, 1000, firm)]))
    .toMatchObject({ outsideGroups: 1, ceilingMinor: "900" });
});

it("keeps failed outside jobs in the denominator and never learns from an outside correction", () => {
  const clean = find(local)!;
  const adverse = find([...local, ...other, job("r", "BU:000:ki", "OTHER", affiliate, 10000)])!;
  expect(adverse).toMatchObject({ failed: 1, tested: 3, outsideGroups: 1, rule: clean.rule });
  const ambiguous = ["a", "b", "c"].map(x => job("x", x + "-" + x, x.toUpperCase(), home, 500));
  expect(find([...ambiguous, job("y", "d-e", "E", firm, 3000)])).toBeUndefined();
  expect(find([...local, job("post", "FF:020:of", "ERROR", home, 100)])).toBeUndefined();
  expect(read([...local, local[0]!.replace("DM_lz", "OLD")])).toBeUndefined();
  expect(read([...local, "not a row"])).toBeUndefined();
  expect(find([...local, ...other.map(x => x.replace("USD", "CAD"))])).toBeUndefined();
});

it("infers integer batches on unnamed columns, only within the observed range and with unique rounding", () => {
  const batch = (n: number, y: number | "", payer = home) =>
    [randomUUID(), payer, vendor, payer, "store", n, y, y === "" ? 0 : 100, "USD"].join(",");
  const fields = "job_id,payer,supplier,controller,desk,c17,c29,paid_minor,currency";
  const parse = (rows: string[]) => correctionRegister([fields, ...rows].join("\n"), home);
  const training = [23, 24, 25, 35, 36, 37].map(n => batch(n, Math.ceil(n / 12)));
  const pending = batch(29, "");
  const data = [...training, pending, batch(26, 3, firm), batch(34, 3, affiliate)];
  const result = RepairReview.parse(discoverRepair(parse(data)!, home, "USD"));
  expect(result).toMatchObject({ rule: { divideBy: 12, rounding: "up", minimum: 23, maximum: 37 },
    previews: [{ result: "3" }], tested: 2, failed: 0 });
  for (let n = 23; n <= 37; n++) expect(replayRepair(result.rule, String(n))).toBe(String(Math.ceil(n / 12)));
  for (const x of ["23.5", "2e1", "038", "38", "-25", "22"]) expect(replayRepair(result.rule, x)).toBeNull();
  expect(parse(training)).toBeUndefined();
  const ties = [12, 24, 36, 48, 60].map(n => batch(n, n / 12));
  expect(discoverRepair(parse([...ties, pending])!, home, "USD")).toBeUndefined();
  expect(discoverRepair(parse([...data, batch(26, 4)])!, home, "USD")).toBeUndefined();
});

it("risks less on a broad price even when a single expensive outlier would maximize receipts", () => {
  const prices = ["1200", "5000"];
  const choices = switchScenarios(prices, "0", "0")!;
  expect(choices.best).toEqual({ price: 1199n, groups: 2, contribution: 2398n, retained: 1199n });
  expect(choices.full).toEqual({ price: 4999n, groups: 1, contribution: 4999n, retained: 0n });
  expect(switchScenarios(prices, "300", "100")?.best).toEqual({
    price: 899n, groups: 2, contribution: 1598n, retained: 799n });
  expect(switchScenarios(prices, "4900", "99")?.best.groups).toBe(0);
  expect(switchScenarios(prices, "-1", "0")).toBeNull();
  expect(switchScenarios([], "0", "0")?.best.groups).toBe(0);
});
