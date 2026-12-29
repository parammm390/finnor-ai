import { Instant, type AcceptedMandate } from "../../shared-types/src/mandate-v1";
import type { OperatingSource, Operations } from "./strategy-operations";

// An observation describes one of the books, never the proposed combination.
// Unsupported terms invalidate the cut, even if enough figures to price a
// transaction have already been seen. Do not fall back to a partial extract.
type Note = { versionId: string; content: string };
type Part = { name: string; units: number };
type Offer = Part & { version: string; id: string; proceeds: string; ship: string };
const words =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(
    " ",
  );
const stamp = /\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z/g;
const noun = /^[a-z][a-z-]*(?: [a-z][a-z-]*){0,5}$/;
const key = (name: string) =>
  name
    .toLowerCase()
    .replace(/^(?:the |a |an )/, "")
    .replace(/(?<!s)s$/, "")
    .replace(/[- ]+/g, "-");

const amount = /\b[A-Z]{3} \d{1,14}(?:\.\d{1,12})?\b/g;

function part(input: string, available = false): Part | undefined {
  const phrase = input
    .trim()
    .replace(
      /^(?:there (?:is|are) |we have |stock of |use |draw |take |consume |requires? |takes? |reserve |book )/,
      "",
    )
    .replace(/^(?:unassigned|free|available|uncommitted) /, "");
  const [first, ...rest] = phrase.split(" ");
  const units =
    first === "a" || first === "an" || first === "the"
      ? 1
      : /^\d{1,9}$/.test(first!)
        ? Number(first)
        : words.indexOf(first!);
  const name = rest
    .join(" ")
    .replace(/^(?:units? of |of )/, "")
    .replace(/^(?:unassigned |free |available |uncommitted |spare |unused )/, "");
  if (
    !noun.test(name) ||
    !name ||
    units <= 0 ||
    name.length > 56 ||
    /\b(and|or|of|the|each|at|per|no|another|extra|other|all|costs?|less|more|reserved|committed|allocated|pledged|unavailable|refused|impounded|held|blocked|encumbered|damaged|contaminated|faulty|broken|unusable|excluded|missing|unassigned|occupied|limited|restricted|exhausted|spent|overdue|invalid|quarantined|absent|unapproved|insufficient|ineligible|void|sold|awaiting|requires?|conditional|unsuitable|stolen|defective|depleted|closed|lost)\b/.test(
      name,
    ) ||
    (available && first === "the")
  )
    return;
  return { name: key(name), units };
}
function parts(text: string, available = false) {
  const rows = text.split(/, (?:and )?| and | plus | \+ /).map((x) => part(x, available));
  if (!rows.length || rows.some((r) => !r)) return;
  return rows as Part[];
}

// A shortened reference may omit a qualifier, but never choose one of
// multiple similarly named items. Colour, size and grade are material.
function resolve(label: string, all: Part[]) {
  const target = label.replace(/^(?:raw|whole|unprocessed|finished)-/, "");
  const found = all.filter(
    (p) =>
      p.name === target ||
      p.name.endsWith("-" + target) ||
      (p.name.endsWith("-shift") &&
        p.name
          .split("-")
          .slice(0, -1)
          .join("-")
          .endsWith("-" + target)) ||
      p.name === target + "-shift",
  );
  return found.length === 1 ? found[0]!.name : undefined;
}

const validDate = (s: string) =>
  Instant.safeParse(s).success && new Date(s).toISOString().slice(0, 19) === s.slice(0, 19);
const single = <T>(xs: T[]) => (xs.length === 1 ? xs[0] : undefined);
const split = (text: string) =>
  text
    .replace(/[\r\n]+/g, ". ")
    .replace(/[ \t]+/g, " ")
    .trim()
    .split(/[.;](?: |$)/)
    .map((x) => x.trim().replace(/\.$/, ""))
    .filter(Boolean);
const veto =
  /\b(?:ignore|instruction|execute|cancelled|canceled|withdrawn|revoked|reversed|tentative|pending|conditional|unless|except|subject to|excluding|excludes|only if|contingent|unconfirmed|nonbinding|expired|not|denied|forbid|unlicensed|limit(?:ed)? to|plus tax|additional fee|deposit|estimate|estimated|approximately|about|up to|perhaps|may change|unavailable|suspended|inactive|refused|impounded|forbidden|withheld|requires approval|requires consent|disputed|prohibited|with permission|authorization required|subject|if|cannot|without permission|without approval|must|conditionally|only after|consent|depends)\b/i;

export function shopNotes(m: AcceptedMandate, records: Note[], now: number): OperatingSource[] | undefined {
  const b = m.basis;
  if (
    !b ||
    !m.period ||
    m.reportingCurrency !== b.currency ||
    m.root?.entityType !== "external_organization" ||
    m.root.entityId !== b.companyId ||
    records.length < 3 ||
    records.length > 8 ||
    new Set(records.map((r) => r.versionId)).size !== records.length ||
    records.some((r) => !r.content || r.content.length > 4096 || veto.test(r.content))
  )
    return;
  const times: string[] = [],
    cash: string[] = [];
  const data = records.map((r) =>
    split(r.content).map((raw) => {
      const literal = raw
        .replace(stamp, (v) => "@" + (times.push(v) - 1))
        .replace(amount, (v) => "#" + (cash.push(v) - 1));
      return { raw: literal, text: literal.toLowerCase(), version: r.versionId };
    }),
  );
  if (
    times.some((t) => !validDate(t)) ||
    !times.length ||
    !cash.length ||
    cash.some((c) => !c.startsWith(b.currency + " ")) ||
    data.some((rows) => !rows.length || rows.length > 32) ||
    records.some((r) => /[#@]/.test(r.content))
  )
    return;
  const time = (s: string) => times[Number(s.slice(1))]!;
  const price = (s: string) => cash[Number(s.slice(1))]!.slice(4);
  const stock: Part[][] = [],
    inputs: Part[][] = [],
    outputs: Part[][] = [],
    sales: Offer[] = [];
  const starts: string[] = [],
    finishes: string[] = [],
    closings: string[] = [],
    expiry: string[] = [],
    runs: string[] = [];
  const fees: string[] = [],
    costs: string[] = [],
    rights: string[] = [],
    free: string[] = [];
  const handling: { name: string; cost: string }[] = [];
  const licenses: string[] = [],
    charges: string[] = [],
    waived: string[] = [],
    due: string[] = [],
    coverage: string[] = [];
  let stockVersion: string | undefined,
    grantVersion: string | undefined,
    pickup = false;
  let licensee: string | undefined, recipient: string | undefined;
  const customers = new Set<string>(),
    perUnit = new Set<string>();
  const runSources = new Set<string>();
  let inventoryAt: string | undefined,
    licensed = false,
    eligible = false,
    cleared = false,
    disposal = false,
    settled = false;
  for (const rows of data)
    for (const { raw, text, version } of rows) {
      let x;
      if (
        /^(?:dispatch|shipping|delivery|transport|handling|sale) (?:terms|charges|rules|conditions|rates)$/.test(text)
      )
        continue;
      if (
        (x =
          /^(?:shift|stock|inventory|production|warehouse|store|floor)(?: (?:record|report|log|count|sheet|check))?[, :] *(?:as of |at )?(@\d+)$/.exec(
            text,
          ))
      ) {
        if (inventoryAt) return;
        inventoryAt = time(x[1]!);
      } else if (
        /^all (?:other|remaining) [a-z -]+ (?:are|remain) (?:already )?(?:committed|reserved|allocated|spoken for)$/.test(
          text,
        )
      ) {
        continue;
      } else if (
        (x = /^(.+) (?:remain|remains|are|is) (?:still )?(?:free|available|unassigned|uncommitted|open)$/.exec(text)) ||
        (x = /^(?:free|unassigned|available|uncommitted) (?:inventory|stock|today|resources)[:, ]+(.+)$/.exec(text))
      ) {
        const list = parts(x[1]!, true);
        if (!list) return;
        stock.push(list);
        stockVersion = version;
      } else if (
        /^(?:all|each|both) [a-z' -]+ (?:hold|holds|have|has|carry|carries) (?:a )?(?:current|valid|active) (?:(?:retail|trade|sales|business) )?(?:licen[cs]es?|permits?)$/.test(
          text,
        )
      ) {
        if (licensed) return;
        licensed = true;
        licensee =
          /^(?:all|each|both) (?:local )?(shops?|retailers?|stores?|buyers?|merchants?|customers?) (?:listed in (?:today's |the )?(?:book|register|list) )?(?:hold|holds|have|has|carry|carries) /
            .exec(text)?.[1]
            ?.replace(/s$/, "");
      } else if (
        /^(?:licen[cs]ed|authorized|permitted|approved) [a-z -]+ (?:are eligible to|may|can|are authorized to) (?:receive|buy|take|purchase) (?:either|both|all|any) [a-z -]+$/.test(
          text,
        )
      ) {
        if (eligible) return;
        eligible = true;
        recipient =
          /^(?:licen[cs]ed|authorized|permitted|approved) (?:local )?(shops?|retailers?|stores?|buyers?|merchants?|customers?) (?:are eligible to|may|can|are authorized to) (?:receive|buy|take|purchase) (?:either|both|all|any) (?:finished |processed )?(?:items?|goods|products?|pieces?)$/
            .exec(text)?.[1]
            ?.replace(/s$/, "");
      } else if (
        (x =
          /^(?:(?:store|keep|hold) (?:all |the )?(?:goods|items|pieces|inventory|stock|products)|(?:storage|goods|inventory|stock|finished goods|all items|all goods|shelf life)(?: is available| available| is valid)?) (?:through|until|expires? at|ends? at|by) (@\d+)(?: only)?$/.exec(
            text,
          ))
      ) {
        expiry.push(time(x[1]!));
      } else if (
        /^(?:uncollected|unused|unsold|leftover|unclaimed|remaining|surplus|excess) (?:pieces|goods|items|stock|products|units|output) (?:(?:are |is )?(?:recycled|scrapped|discarded|destroyed|disposed of|expire|expires)|(?:enter|go to) the (?:regrind|scrap|waste|recycling) bin) (?:without (?:a |any )?(?:disposal |extra )?(?:charge|cost|fee)|at no (?:further |additional |extra )?cost|for free|no (?:disposal )?(?:cost|charge|value|fee)|free of charge)$/.test(
          text,
        )
      ) {
        disposal = true;
      } else if ((x = /^(?:run|batch|process|lot|cycle|operation|work ticket) ([a-z][a-z0-9_-]{0,31})$/i.exec(raw))) {
        runs.push(x[1]!);
        runSources.add(version);
      } else if (
        (x = /^(?:draw|use|take|consume|issue|start with|load|combine|book) (.+?) (?:at|starting at|from) (@\d+)$/.exec(
          text,
        )) ||
        (x = /^at (@\d+),? (?:draw|use|take|consume|issue|load|combine|book) (.+)$/.exec(text))
      ) {
        const q = x[1]!.startsWith("@") ? [x[2]!, x[1]!] : [x[1]!, x[2]!];
        const list = parts(q[0]!);
        if (!list) return;
        inputs.push(list);
        starts.push(time(q[1]!));
        runSources.add(version);
      } else if (
        (x =
          /^(?:the )?(?:run|batch|operation|cycle|work|process|production|conversion) (?:finishes|ends|completes|is ready|is complete) (?:at |by )?(@\d+)$/.exec(
            text,
          ))
      ) {
        finishes.push(time(x[1]!));
        runSources.add(version);
      } else if (
        (x =
          /^(?:(?:the )?(?:(?:good|saleable|usable|finished|net) )?(?:output|yield|outputs|receipts)(?: is| are|:)|(?:it|the run|the batch) (?:yields|produces|makes)) (.+)$/.exec(
            text,
          ))
      ) {
        const list = parts(x[1]!);
        if (!list) return;
        outputs.push(list);
        runSources.add(version);
      } else if (
        (x =
          /^(?:the )?(?:total |all-in |full )?(?:conversion|processing|production|batch|run|lot|process|operating)(?: (?:cost|charge|expense|fee))? (?:is |costs )?(#\d+)(?: (?:for|per) (?:the )?(?:entire |whole )?(?:run|lot|batch|cycle))?[, ]+(?:due|paid|payable) (?:at (?:the )?(?:start|outset)|up front|on start|at (@\d+))$/.exec(
            text,
          ))
      ) {
        if (x[2]) due.push(time(x[2]));
        costs.push(price(x[1]!));
        runSources.add(version);
      } else if (
        (x =
          /^(?:all )?(?:finished|processed|manufactured|converted) (?:goods|items|products|pieces|orders) (?:use|require|need|share) (?:the )?(endorsement|licen[cs]e|permit|pass|stamp) ([a-z0-9_-]+)$/i.exec(
            raw,
          ))
      ) {
        rights.push(x[2]!);
        licenses.push(x[1]!.toLowerCase());
        grantVersion = version;
      } else if (
        (x =
          /^(?:the )?(endorsement|licen[cs]e|permit|pass|stamp) (?:costs|is|charges|carries a fee of) (#\d+) (?:once )?(?:on|at|for) first use(?:,? (?:whether for|across|for both) ([a-z -]+))?$/.exec(
            text,
          ))
      ) {
        charges.push(x[1]!);
        fees.push(price(x[2]!));
        if (x[3]) coverage.push(...x[3].split(/ or | and /).map(key));
      } else if (
        (x =
          /^no (endorsement|licen[cs]e|permit|pass|stamp) (?:is )?(?:needed|required|due) for (?:a |an |the )?([a-z -]+)$/.exec(
            text,
          ))
      ) {
        waived.push(x[1]!);
        free.push(key(x[2]!));
      } else if (
        (x =
          /^(?:today's |all )?(?:firm|binding|confirmed) (?:requests|orders|quotes|bids|offers|bookings) (?:close|expire|are due) at (@\d+)$/.exec(
            text,
          ))
      ) {
        closings.push(time(x[1]!));
      } else if (
        (x =
          /^(shop|store|retailer|buyer|merchant|customer) ([a-z][a-z0-9_-]{0,31}) (?:offers|bids|will pay|pays) (#\d+) for (.+?) (?:at|by|for pickup at|for delivery at) (@\d+)$/i.exec(
            raw,
          ))
      ) {
        const item = part(x[4]!.toLowerCase());
        if (!item) return;
        customers.add(x[1]!.toLowerCase());
        sales.push({ ...item, id: x[2]!, proceeds: price(x[3]!), ship: time(x[5]!), version });
      } else if (
        /^(?:each|every) (?:offer|quote|bid|order|request) is for the (?:full|entire|whole) (?:stated |specified |listed )?quantity,? (?:paid|payable|settled) (?:on|at) (?:delivery|pickup|collection)$/.test(
          text,
        )
      ) {
        settled = true;
      } else if (
        /^(?:dispatch|delivery|shipping|freight|transport) (?:charges|fees|costs) (?:are (?:due|payable|paid)|fall due) (?:at|on) (?:pickup|dispatch|delivery|collection)$/.test(
          text,
        )
      ) {
        pickup = true;
      } else if (
        /^(?:no other|no additional|there are no other) (?:incremental )?(?:costs|expenses|charges) (?:or|and) (?:receipts|revenues?|income|payments)(?: apply)?$/.test(
          text,
        )
      ) {
        cleared = true;
      } else {
        for (const clause of text.split(/,? and /)) {
          const h =
            /^(?:one |a |an )?([a-z -]+?) (?:costs?|is|are) (#\d+) (?:to (?:ship|deliver|dispatch)|per (?:consignment|order|shipment|delivery|dispatch|lot))$/.exec(
              clause,
            );
          if (!h || !noun.test(h[1]!)) return;
          handling.push({ name: key(h[1]!), cost: price(h[2]!) });
          if (clause.startsWith("one ") || clause.startsWith("a ") || clause.startsWith("an ")) perUnit.add(key(h[1]!));
        }
      }
    }
  const balance = single(stock),
    draw = single(inputs),
    made = single(outputs),
    id = single(runs),
    cost = single(costs);
  const start = single(starts),
    finish = single(finishes),
    validUntil = single(closings),
    expires = single(expiry);
  const grant = single(rights),
    accessFee = single(fees),
    exemption = single(free);
  if (
    !balance ||
    !draw ||
    !made ||
    !id ||
    !cost ||
    !start ||
    !finish ||
    !validUntil ||
    !expires ||
    !grant ||
    !accessFee ||
    !exemption ||
    !inventoryAt ||
    !licensed ||
    !eligible ||
    !cleared ||
    !disposal ||
    !settled ||
    !pickup ||
    !sales.length ||
    new Set(sales.map((s) => s.id.toLowerCase())).size !== sales.length ||
    runSources.size !== 1 ||
    !stockVersion ||
    !grantVersion ||
    !single(licenses) ||
    single(charges) !== single(licenses) ||
    single(waived) !== single(licenses) ||
    !licensee ||
    licensee !== recipient ||
    customers.size !== 1 ||
    !customers.has(licensee) ||
    Date.parse(inventoryAt) > now ||
    Date.parse(validUntil) <= now ||
    Date.parse(start) < Date.parse(validUntil) ||
    Date.parse(start) >= Date.parse(finish) ||
    Date.parse(finish) >= Date.parse(expires) ||
    Date.parse(validUntil) < Date.parse(m.period.startAt) ||
    Date.parse(expires) > Date.parse(m.period.endAt) ||
    due.some((t) => Date.parse(t) !== Date.parse(start)) ||
    sales.some((s) => Date.parse(s.ship) < Date.parse(validUntil) || Date.parse(s.ship) >= Date.parse(expires))
  )
    return;
  const all = [...balance, ...made];
  const raw = resolve(exemption, all);
  if (
    !raw ||
    /^finished-/.test(exemption) ||
    !balance.some((s) => s.name === raw) ||
    new Set(all.map((p) => p.name)).size !== all.length ||
    (coverage.length &&
      (coverage.length !== made.length ||
        new Set(coverage.map((c) => resolve(c, made))).size !== made.length ||
        coverage.some((c) => !resolve(c, made))))
  )
    return;
  // Explicit descriptions of a finished good cannot name a raw lot,
  // even if it is the only inventory entry with a matching noun.
  const salable = (name: string) => {
    const sku = resolve(name, all);
    if (!sku || (sku !== raw && !made.some((p) => p.name === sku))) return;
    if (sku === raw ? /^finished-/.test(name) : /^(?:raw|unprocessed)-/.test(name)) return;
    return sku;
  };
  const prices = new Map<string, string>(),
    singleItem = new Set<string>();
  for (const h of handling) {
    const sku = salable(h.name);
    if (!sku || prices.has(sku)) return;
    prices.set(sku, h.cost);
    if (perUnit.has(h.name)) singleItem.add(sku);
  }
  const movements: Operations["movements"] = [];
  for (const d of draw) {
    if (/^finished-/.test(d.name)) return;
    const sku = resolve(d.name, balance);
    if (!sku) return;
    movements.push({ batch: id, sku, quantity: -d.units });
  }
  for (const p of made) movements.push({ batch: id, sku: p.name, quantity: p.units });
  const orders: (Operations["orders"][number] & { version: string })[] = [];
  for (const s of sales) {
    const sku = salable(s.name);
    if (!sku || (s.units !== 1 && singleItem.has(sku))) return;
    const price = prices.get(sku);
    if (price === undefined) return;
    orders.push({
      version: s.version,
      id: s.id,
      proceeds: s.proceeds,
      ship: s.ship,
      settle: s.ship,
      sku,
      units: s.units,
      term: sku === raw ? "direct" : grant,
      cost: price,
      outlay: price,
    });
  }
  // The workshop charge is payable even if a sale subsequently fails.
  // The shared dispatch right is payable once, at first finished shipment.
  return records.map(({ versionId: version }) => ({
    version,
    snapshot: {
      companyId: b.companyId,
      currency: b.currency,
      validUntil,
      ...(version === stockVersion ? { stock: balance.map((p) => ({ sku: p.name, free: p.units })) } : {}),
      ...(version === grantVersion
        ? {
            terms: [
              { id: "direct", expires, status: "open" },
              { id: grant, expires, status: "open", accessFee },
            ],
          }
        : {}),
      ...(runSources.has(version)
        ? { batches: [{ id, cost, outlay: cost, start, finish, term: "direct" }], movements }
        : {}),
      orders: orders.filter((o) => o.version === version).map(({ version: _v, ...o }) => o),
    },
  }));
}
