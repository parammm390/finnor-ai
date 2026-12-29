import { z } from "zod";
import { Instant, type AcceptedMandate } from "../../shared-types/src/mandate-v1";
import type { OperatingSource, Operations } from "./strategy-operations";

const numbers = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
];
const count = "(?:[1-9][0-9]?|" + numbers.slice(1).join("|") + ")";
const quantity = (word: string) => Number(word) || numbers.indexOf(word.toLowerCase());
const code = "[a-z0-9][a-z0-9_-]{0,39}";
const instant = "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:[.][0-9]{1,3})?(?:Z|[+-][0-9]{2}:[0-9]{2})";
const right = "(?:badge|pass|credential|licen[cs]e|permit|card|key|token)";
const slot = "(?:shift|slot|session|window)";
const unit = "[a-z][a-z-]{1,30}";
const kind = (word: string) => word.toLowerCase().replace(/ies$/, "y").replace(/s$/, "");
const firm = "(?:firm|confirmed|binding)";
const booking = "(?:booking|reservation|job|order|appointment)";
const staff = "(?:[a-z][a-z-]{1,25} )?";
const forUse = "(?:once )?(?:on|at|for) (?:the )?first use";
const daily = "(?: that day| each day| of the day| per day)?";
const clause = (source: string) => new RegExp("^(?:" + source + ")$", "i");

type Job = { version: string; id: string; proceeds: string; cost?: string; credential?: string; shift?: number };
type Sheet = Pick<Operations, "orders" | "terms" | "stock"> & {
  validUntil: string;
  companyId: string;
  currency: string;
};

// Read a single day of firm, optional assignments. The caller supplies a
// complete authorized observation cut. Every clause must be accounted for.
// These quotes can support a comparison but grant no spending authority.
export function serviceNotes(
  m: AcceptedMandate,
  records: { versionId: string; content: string }[],
  now: number,
): OperatingSource[] | undefined {
  const currency = m.reportingCurrency;
  if (
    !m.basis ||
    !m.period ||
    m.intent?.metric === "unspecified" ||
    !currency ||
    !/^[A-Z]{3}$/.test(currency) ||
    m.basis.currency !== currency ||
    m.root?.entityType !== "external_organization" ||
    m.root.entityId !== m.basis.companyId ||
    !records.length ||
    records.length > 8 ||
    new Set(records.map((r) => r.versionId)).size !== records.length ||
    records.some((r) => !z.uuid().safeParse(r.versionId).success || !r.content.trim() || r.content.length > 8192)
  )
    return;

  const money = currency + " ([0-9]{1,15}(?:[.][0-9]{1,12})?)";
  const fee = clause(
    "(?:the )?(?:[a-z][a-z-]{0,25} ){1,3}(?:charges|bills|collects) (?:a )?(?:non[- ]?refundable )?" +
      money +
      " " +
      forUse +
      " of (?:each|every) (?:registered )?(" +
      right +
      ")" +
      daily,
  );
  const perCredential = clause(
    "(?:each|every) (?:registered )?(" +
      right +
      ") (?:costs|incurs|is charged) (?:a )?(?:non[- ]?refundable )?" +
      money +
      " " +
      forUse +
      daily,
  );
  const limit = clause(
    "(?:each|every|one|a) (" +
      right +
      ") (?:allows|covers|permits|supports) (?:at most|up to|a maximum of) (" +
      count +
      ") (" +
      unit +
      ")" +
      daily,
  );
  const unused = clause("unused (" + right + ")(?:es|s) (?:incur no charge|are free|cost nothing|carry no fee)");
  const shifts = clause(
    "(" +
      count +
      ") (" +
      staff +
      "(" +
      slot +
      "))s? (?:are|is) (?:open|available|staffed) (?:from|between) (" +
      instant +
      ") (?:to|until|and) (" +
      instant +
      "),? (?:with )?(?:one|1) (" +
      unit +
      ") (?:per|for each) (" +
      slot +
      ")",
  );
  const payable = clause(
    "(" + right + ") (?:charges?|fees?) (?:(?:fall|are|is) )?(?:due|payable) (?:at|by) (" + instant + ")",
  );
  const cutoff = clause(
    "(?:" + booking + "s? (?:close|closes|end|ends) at|" + booking + " deadline (?:is )?(?:at )?) ?(" + instant + ")",
  );
  const ownership = clause(
    "(registrations|" +
      right +
      "(?:es|s)) (?:belong to|are held by|are owned by) the reporting (?:organi[sz]ation|entity|company) and (?:run through|expire at|are valid (?:through|until)) (" +
      instant +
      ")",
  );
  const confirmed = clause(firm + " " + booking + "s are (?:indivisible|all[- ]or[- ]nothing)");
  const restricted = clause(
    "(?:no use outside|use is restricted to|use is limited to) (?:the )?(?:booked|assigned|reserved) (" +
      staff +
      slot +
      ")s",
  );
  const complete = clause("(?:there are )?no (?:other|additional|extra) (?:charges|fees|costs|expenses)(?: apply)?");
  const receipts = clause(
    "(?:(?:customer|client) )?(?:funds|payments|receipts) (?:clear|settle|arrive)(?: after the [a-z-]+ closes)? at (" +
      instant +
      ")",
  );
  const quote = clause(
    booking +
      " (" +
      code +
      ") (?:pays|will pay|earns|brings in) " +
      money +
      " (?:after|on|upon) (?:certification|completion|delivery|performance|fulfillment|service)",
  );
  const expense = clause(
    "all (?:expenses|costs|charges) (?:apart from|excluding|except) (" +
      right +
      ") (?:use|fees?|charges?) (?:total|come to|are|amount to) " +
      money +
      "(?:,| and)? (?:are )?(?:due|payable) (?:at|on|upon) (?:booking|reservation)",
  );
  const registration = clause("registered (" + right + ")(?::| is)? (" + code + ")");
  const assignment = clause("(" + staff + slot + ")(?::| is)? #?(" + count + ")");
  const heading = clause("(?:day[- ]pass|daily access|access|booking|service) (?:policy|terms|rules)");

  const jobs: Job[] = [];
  const rights = new Set<string>(),
    roles = new Set<string>();
  const bind = (word: string) =>
    rights.add(
      word
        .toLowerCase()
        .replace(/passes$/, "pass")
        .replace(/(?<!s)s$/, ""),
    );
  let access: { cost: string; version: string } | undefined,
    cap: { units: number; service: string; version: string } | undefined;
  let hours: { start: string; end: string; available: number; service: string; version: string } | undefined;
  let expires: string | undefined, due: string | undefined, close: string | undefined, clear: string | undefined;
  let unusedFree = false,
    indivisible = false,
    allCosts = false,
    shiftsOnly = false;
  for (const { versionId: version, content } of records) {
    let job: Job | undefined;
    const text = content.trim().replace(/\s+/g, " ");
    if (
      /\b(?:not|never|without|pending|approval|unauthorized|revoked|withdrawn|excepted|provisional|cancelled|optional|conditional|suspended|disputed|expired|invalid|waived|tentative)\b/i.test(
        text,
      ) ||
      /\b(?:no (?!charge|use outside|additional|other|extra)|rarely|may|might|sometimes|usually|normally|could|seldom|unless|declined|unavailable|unregistered|refused|refundable)\b/i.test(
        text.replace(/non[- ]refundable/gi, "nonrefundable"),
      )
    )
      return;
    for (const line of text.split(/(?:\.(?= |$)|;) */).filter(Boolean)) {
      let hit: RegExpExecArray | null;
      if (heading.test(line)) continue;
      if (!access && (hit = fee.exec(line))) {
        bind(hit[2]!);
        access = { cost: hit[1]!, version };
      } else if (!access && (hit = perCredential.exec(line))) {
        bind(hit[1]!);
        access = { cost: hit[2]!, version };
      } else if (!cap && (hit = limit.exec(line))) {
        bind(hit[1]!);
        cap = { units: quantity(hit[2]!), service: kind(hit[3]!), version };
      } else if (!unusedFree && (hit = unused.exec(line))) {
        bind(hit[1]!);
        unusedFree = true;
      } else if (!hours && (hit = shifts.exec(line))) {
        if (hit[3]!.toLowerCase() !== hit[7]!.toLowerCase()) return;
        roles.add(hit[2]!.toLowerCase());
        hours = { start: hit[4]!, end: hit[5]!, available: quantity(hit[1]!), service: kind(hit[6]!), version };
      } else if (!due && (hit = payable.exec(line))) {
        bind(hit[1]!);
        due = hit[2]!;
      } else if (!close && (hit = cutoff.exec(line))) close = hit[1]!;
      else if (!expires && (hit = ownership.exec(line))) {
        if (hit[1]!.toLowerCase() !== "registrations") bind(hit[1]!);
        expires = hit[2]!;
      } else if (!indivisible && confirmed.test(line)) indivisible = true;
      else if (!shiftsOnly && (hit = restricted.exec(line))) {
        roles.add(hit[1]!.toLowerCase());
        shiftsOnly = true;
      } else if (!allCosts && complete.test(line)) allCosts = true;
      else if (!clear && (hit = receipts.exec(line))) clear = hit[1]!;
      else if ((hit = quote.exec(line))) {
        job = { version, id: hit[1]!, proceeds: hit[2]! };
        jobs.push(job);
      } else if (job && !job.cost && (hit = expense.exec(line))) {
        bind(hit[1]!);
        job.cost = hit[2]!;
      } else if (job && !job.credential && (hit = registration.exec(line))) {
        bind(hit[1]!);
        job.credential = hit[2]!;
      } else if (job && !job.shift && (hit = assignment.exec(line))) {
        roles.add(hit[1]!.toLowerCase());
        job.shift = quantity(hit[2]!);
      } else return;
    }
  }
  if (
    !access ||
    !unusedFree ||
    !cap ||
    !hours ||
    !due ||
    !expires ||
    !close ||
    !clear ||
    !indivisible ||
    !shiftsOnly ||
    !allCosts ||
    roles.size !== 1 ||
    rights.size !== 1 ||
    cap.service !== hours.service ||
    !jobs.length ||
    jobs.length > 32 ||
    new Set(jobs.map((j) => j.id.toLowerCase())).size !== jobs.length ||
    hours.available > 32 ||
    ![hours.start, hours.end, due, expires, close, clear].every((at) => Instant.safeParse(at).success)
  )
    return;

  // The closing time is the last decision point. Reserve every charge
  // before any forecast collection. The completion and clearance clocks
  // are for comparison only, including a stated after-close settlement.
  const at = Date.parse;
  if (
    !(
      now < at(close) &&
      at(m.period.startAt) <= at(close) &&
      at(close) <= at(due) &&
      at(close) < at(hours.start) &&
      at(hours.start) < at(hours.end) &&
      at(hours.end) < at(expires) &&
      at(due) <= at(clear) &&
      at(hours.end) < at(clear) &&
      at(clear) < at(m.period.endAt)
    ) ||
    hours.start.slice(0, 10) !== hours.end.slice(0, 10) ||
    hours.start.slice(19).replace(/^\.[0-9]+/, "") !== hours.end.slice(19).replace(/^\.[0-9]+/, "")
  )
    return;

  const sheets = new Map<string, Sheet>();
  for (const r of records)
    sheets.set(r.versionId, {
      companyId: m.basis.companyId,
      currency,
      validUntil: close,
      stock: [],
      terms: [],
      orders: [],
    });
  const credentials = new Map<string, string>();
  for (const job of jobs) {
    const { id, credential, shift, cost, proceeds } = job;
    if (!credential || !cost || !shift || shift > hours.available) return;
    const key = credential.toLowerCase();
    if (credentials.has(key) && credentials.get(key) !== credential) return;
    credentials.set(key, credential);
    sheets
      .get(job.version)!
      .orders.push({
        id,
        term: credential,
        sku: "uses/" + credential,
        units: 1,
        additional: [{ sku: "staff/" + shift, units: 1 }],
        proceeds,
        cost,
        outlay: cost,
        ship: hours.end,
        settle: clear,
      });
  }
  for (const id of credentials.values()) {
    sheets.get(access.version)!.terms.push({ id, status: "open", expires, accessFee: access.cost });
    sheets.get(cap.version)!.stock.push({ sku: "uses/" + id, free: cap.units });
  }
  for (let i = 1; i <= hours.available; i++) sheets.get(hours.version)!.stock.push({ sku: "staff/" + i, free: 1 });
  return [...sheets].map(([version, snapshot]) => ({ version, snapshot }));
}
