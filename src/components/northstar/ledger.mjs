import { sources as sampleSources } from "../marketing/story/northstar.mjs";
// Local deal records. No inferred prose or model answers are stored in starter data.
export const roles = [
  "analyst",
  "diligence",
  "memo",
  "closing",
  "dependencies",
  "custom",
];
export const modeNames = [
  "Deal analysis",
  "Diligence",
  "Investment memo",
  "Closing",
  "Dependencies",
  "Custom mission",
];
export const botMode = [3, 1, 4, 5];
export const uid = () => globalThis.crypto.randomUUID();
export const dollar = (n) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(n);
export function newRoom(name, example = false) {
  const r = {
    key: uid(),
    name,
    example,
    seq: 0,
    workSeq: 0,
    sources: [],
    checks: [],
    turns: [],
    notes: [],
    draft: "",
    history: [],
    rev: 1,
  };
  if (!example) return r;
  r.sources = sampleSources.map(s => ({ ...s, version: 1 }));
  r.seq = r.sources.length;
  r.sources.at(-1).kind = "ledger";
  r.sources.at(-1).name = "Regional subset · Customer ledger.csv";
  r.sources.at(-1).scope =
    "Illustrative regional subset only. Do not equate with full-year company totals.";
  r.checks = [
    ["Obtain a customer mapping", "Controller", [], "Diligence"],
    ["Retest customer concentration", "Mira Shah", ["W1"], "Diligence"],
    ["Collect signed lender consent", "Legal", [], "Closing"],
    ["Record the committee vote", "Committee chair", ["W2"], "Closing"],
    ["Complete closing review", "Deal lead", ["W3", "W4"], "Closing"],
  ].map(([title, owner, wait, area]) => ({
    id: "W" + ++r.workSeq,
    title,
    owner,
    wait,
    area,
    version: 1,
    proof: null,
  }));
  return r;
}
export function csvRows(raw) {
  const out = [];
  let fields = [],
    value = "",
    quoted = false;
  function end() {
    fields.push(value.trim());
    value = "";
  }
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') {
      if (quoted && raw[i + 1] === '"') {
        value += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && c === ",") end();
    else if (!quoted && (c === "\n" || c === "\r")) {
      end();
      if (fields.some(Boolean)) out.push(fields);
      fields = [];
    } else value += c;
  }
  if (quoted) throw Error("Close the quoted CSV field.");
  end();
  if (fields.some(Boolean)) out.push(fields);
  return out;
}
export function exposure(raw, byParent = true) {
  const [columns, ...rows] = csvRows(raw);
  const names = columns?.map((c) => c.toLowerCase()) || [];
  const customer = names.indexOf("customer"),
    parent = names.indexOf("parent"),
    value = names.indexOf("revenue");
  if (
    customer < 0 ||
    value < 0 ||
    !rows.length ||
    new Set(names).size !== names.length
  )
    throw Error(
      "Use a customer and revenue header with at least one row. Parent is optional.",
    );
  if (rows.length > 250) throw Error("Use up to 250 rows per ledger.");
  let total = 0;
  const groups = new Map(),
    accounts = new Map();
  rows.forEach((row, i) => {
    const num = row[value]?.replace(/^\$/, "") || "";
    if (
      !row[customer] ||
      row.length !== names.length ||
      !/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/.test(num)
    )
      throw Error(
        "Check the customer and nonnegative USD amount in row " + (i + 2) + ".",
      );
    const [whole, fraction = ""] = num.replace(/,/g, "").split(".");
    const cents = Number(whole + fraction.padEnd(2, "0"));
    total += cents;
    if (!Number.isSafeInteger(total))
      throw Error("Total exceeds precision limits.");
    const label = byParent && row[parent] ? row[parent] : row[customer];
    groups.set(label, (groups.get(label) || 0) + cents);
    const members = accounts.get(label) || new Map();
    members.set(row[customer], (members.get(row[customer]) || 0) + cents);
    accounts.set(label, members);
  });
  if (!total) throw Error("Add positive revenue before calculating shares.");
  const list = [...groups]
    .map(([name, n]) => ({
      name,
      amount: n / 100,
      share: (n * 100) / total,
      accounts: [...accounts.get(name)]
        .map(([customer, value]) => ({ customer, amount: value / 100 }))
        .sort((a, b) => b.amount - a.amount),
    }))
    .sort((a, b) => b.amount - a.amount);
  return {
    list,
    total: total / 100,
    rows: rows.length,
    byParent,
    hasParent: parent >= 0,
  };
}
export function stress(report, group, fraction) {
  if (
    !report.list.includes(group) ||
    !Number.isInteger(fraction) ||
    fraction < 0 ||
    fraction > 100
  )
    throw Error("Choose a group and a percentage from 0 to 100.");
  const lost = Math.round((Math.round(group.amount * 100) * fraction) / 100);
  return {
    lost: lost / 100,
    remaining: (Math.round(report.total * 100) - lost) / 100,
    share: lost / report.total,
  };
}
export function status(r, t, cache = new Map()) {
  if (!t) return "Blocked";
  if (cache.has(t.id)) return cache.get(t.id);
  cache.set(t.id, "Blocked");
  if (
    t.wait.some(
      (id) =>
        status(
          r,
          r.checks.find((a) => a.id === id),
          cache,
        ) !== "Reviewed",
    )
  )
    return "Blocked";
  const state = !t.proof
    ? "Open"
    : r.sources.some(
          (s) => s.id === t.proof.id && s.version === t.proof.version,
        )
      ? "Reviewed"
      : "Recheck";
  cache.set(t.id, state);
  return state;
}
export function invalidate(r, changed) {
  const touched = new Set(changed);
  for (const t of r.checks)
    if (t.wait.some((id) => touched.has(id))) touched.add(t.id);
  return r.checks.map((t) =>
    touched.has(t.id) ? { ...t, version: t.version + 1, proof: null } : t,
  );
}
export function updateSource(r, record, remove = false) {
  if (
    !remove &&
    (!record.content?.trim() ||
      !record.name?.trim() ||
      record.content.length > 14000 ||
      record.name.length > 120)
  )
    throw Error("Enter a name and 1–14,000 characters of text.");
  if (!remove && record.kind === "ledger") exposure(record.content);
  const old = r.sources.find((f) => f.id === record.id);
  if ((record.id || remove) && !old)
    throw Error("This source no longer exists.");
  if (!old && r.sources.length >= 24)
    throw Error("The workspace holds 24 records. Remove an unused one first.");
  const seq = old ? r.seq : r.seq + 1;
  const src = {
    ...record,
    id: old?.id || "S" + seq,
    version: (old?.version || 0) + 1,
  };
  const sources = old
    ? r.sources.flatMap((f) => (f.id === old.id ? (remove ? [] : [src]) : [f]))
    : [...r.sources, src];
  const invalid = old
    ? r.checks.filter((c) => c.proof?.id === old.id).map((c) => c.id)
    : [];
  return { ...r, sources, seq, rev: r.rev + 1, checks: invalidate(r, invalid) };
}
export function changeTask(r, id, proof) {
  const item = r.checks.find((t) => t.id === id);
  if (!item) throw Error("This check no longer exists.");
  if (
    proof &&
    (status(r, item) === "Blocked" ||
      !r.sources.some((s) => s.id === proof.id && s.version === proof.version))
  )
    throw Error("Review upstream evidence first.");
  const checks = invalidate(r, [id]).map((t) =>
    t.id === id
      ? { ...t, proof: proof ? { id: proof.id, version: proof.version } : null }
      : t,
  );
  return { ...r, rev: r.rev + 1, checks };
}
export function addCheck(r, { title, owner, area, wait }) {
  if (
    !title?.trim() ||
    title.length > 160 ||
    !owner?.trim() ||
    owner.length > 70 ||
    !area ||
    !Array.isArray(wait) ||
    wait.some((id) => !r.checks.find((t) => t.id === id))
  )
    throw Error("Choose a task, owner and valid dependencies.");
  if (r.checks.length >= 35)
    throw Error("This workspace supports up to 35 checks.");
  const id = "W" + (r.workSeq + 1);
  return {
    ...r,
    rev: r.rev + 1,
    workSeq: r.workSeq + 1,
    checks: [
      ...r.checks,
      {
        id,
        title: title.trim(),
        owner: owner.trim(),
        area,
        wait,
        version: 1,
        proof: null,
      },
    ],
  };
}
export function allRecords(r) {
  return [
    ...r.sources,
    ...r.checks.map((c) => ({
      id: c.id,
      version: c.version,
      name: c.title,
      content: [
        c.area,
        "Owner " + c.owner,
        "Status " + status(r, c),
        "Requires " + (c.wait.join(", ") || "no preceding task"),
        "Evidence " + (c.proof ? c.proof.id + " v" + c.proof.version : "none"),
        "Human checklist entry only. It does not establish authorization.",
      ].join(". "),
    })),
  ];
}
export function sourcePayload(r, selected) {
  const records = allRecords(r)
    .filter((s) => selected.includes(s.id))
    .map((s) => ({
      id: s.id,
      name: s.name + " · v" + s.version,
      content: s.scope ? s.scope + "\n" + s.content : s.content,
    }));
  if (JSON.stringify(records).length > 45000)
    throw Error(
      "Choose fewer records to keep this request under 45,000 characters.",
    );
  return records;
}
export function outdated(item, r) {
  if (item.conversation) return false;
  if (
    item.proofVersion &&
    item.proofVersion !== JSON.stringify(r.botEvents || [])
  )
    return true;
  const current = [...r.sources, ...r.checks];
  return item.used.some(
    (a) => !current.some((s) => s.id === a.id && s.version === a.version),
  );
}
export function historyFor(r, n, ids) {
  return r.turns
    .filter(
      (t) =>
        t.mode === n &&
        !outdated(t, r) &&
        t.used.every((u) => ids.includes(u.id)),
    )
    .slice(-4)
    .map((t) => ({ q: t.q, text: t.text.slice(0, 6000) }));
}
export function packet(r) {
  const active = r.notes.filter((n) => !outdated(n, r)),
    ids = new Set(active.flatMap((n) => n.refs));
  return [
    r.name + " · Investment memo",
    "Working draft · Human review required",
    r.draft.trim(),
    ...active.map((n) =>
      [n.title, n.text, n.note && "Analyst note — " + n.note]
        .filter(Boolean)
        .join("\n"),
    ),
    r.checks.length && "Conditions",
    ...r.checks.map((c) =>
      [
        c.title,
        c.owner,
        status(r, c),
        c.proof ? "Evidence " + c.proof.id + " v" + c.proof.version : "",
      ]
        .filter(Boolean)
        .join(" · "),
    ),
    ids.size && "Source register",
    ...allRecords(r)
      .filter((s) => ids.has(s.id))
      .map((s) => "[" + s.id + "] " + s.name + " · v" + s.version),
  ]
    .filter(Boolean)
    .join("\n\n");
}
