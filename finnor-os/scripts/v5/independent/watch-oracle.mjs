import assert from "node:assert/strict";

const day = 86400000;
const matrix = [
  ["", "Asia/Kolkata", "default"],
  [" until  Thursday  ", "Asia/Kolkata", 4],
  [" until Monday", "America/New_York", 1],
  [" until tomorrow", "Asia/Kolkata", null],
  [" until Friday or Saturday", "Asia/Kolkata", null],
  [" until Thursday until Friday", "Asia/Kolkata", null],
];

// Check the local dates on either side of the observed instant, without
// calling the admission parser or assuming a constant UTC offset.
function verifyDeadline(loop, accepted, timezone, weekday) {
  const end = Date.parse(loop.deadline_at);
  const created = Date.parse(loop.created_at);
  assert(created >= Date.parse(accepted) && end > created);
  if (weekday === "default") {
    assert(Math.abs(end - created - 7 * day) < 5000);
    return;
  }
  const fmt = new Intl.DateTimeFormat("en-US", {timeZone: timezone});
  const local = instant => {
    const [m, d, y] = fmt.format(instant).split("/").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  const today = local(Date.parse(accepted));
  const last = today + (weekday + 7 - new Date(today).getUTCDay()) % 7 * day;
  assert.equal(local(end - 1), last);
  assert.equal(local(end), last + day);
}

export function verifyWatch(packet, revision) {
  const {actor, peer, tenantId, cases, works, messages, jobs, counts} = packet;
  assert.equal(packet.revision, revision);
  assert.equal(cases.length, matrix.length);
  assert.equal(messages.length, matrix.length);
  const unique = ids => {
    for (const id of ids) assert.match(id, /^[0-9a-f-]{36}$/);
    assert.equal(new Set(ids).size, ids.length);
  };
  unique([actor, peer, tenantId]);
  unique(cases.map(c => c.first.instruction));
  unique(cases.map(c => c.first.thread));
  unique(works.map(w => w.id));
  unique(works.map(w => w.loop));
  unique(jobs.map(j => j.loop));
  for (const [i, [suffix, timezone, weekday]] of matrix.entries()) {
    const clause = "Watch the waiver" + suffix;
    const {first, retry, reopened, denied} = cases[i];
    assert.equal(cases[i].instruction, clause + ". Draft the bank update now. Don’t send.");
    assert.equal(cases[i].timezone, timezone);
    assert.equal(first.status, 201);
    assert.equal(first.readOnly, true);
    assert.deepEqual(first.planned, []);
    assert.deepEqual(retry, first);
    assert.equal(denied, 404);
    const msg = messages.find(m => m.instruction_id === first.instruction);
    assert.equal(msg.tenant_id, tenantId);
    assert.equal(msg.owner_employee_id, actor);
    assert.equal(msg.thread_id, first.thread);
    assert.equal(msg.original_text, cases[i].instruction);
    const status = weekday === null ? "not_started" : "queued";
    assert.equal(first.watch.status, status, clause);
    assert.deepEqual(reopened, {status: 200, work: null, watch: {status}, refs: []});
    const rows = works.filter(w => w.idempotency_key === "private-watch:" + first.instruction);
    if (weekday === null) {
      assert.deepEqual(first.watch, {status});
      assert.equal(rows.length, 0);
      continue;
    }
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.deepEqual(first.watch, {workId: row.id, objectiveLoopId: row.loop, status});
    assert.deepEqual([row.tenant_id, row.created_by, row.current_owner_id, row.creator],
      [tenantId, actor, actor, actor]);
    assert.deepEqual([row.objective, row.max_actions, row.state], [clause + ". Do not send.", 0, "continue"]);
    verifyDeadline(row, msg.created_at, timezone, weekday);
    assert.deepEqual(jobs.find(j => j.loop === row.loop), {loop: row.loop, status, tenant_id: tenantId});
  }
  assert.equal(works.length, 3);
  assert.equal(jobs.length, 3);
  assert.deepEqual(counts, {actions: 0, effects: 0, postings: 0, invocations: 0, loops: 3});
}
