'use strict';
// The only inputs accepted here are the two explicit planning grants in the public example.
// The array index is hour - 1. Branch once per job, separately considering omission.
function grantRows(data, allow){
  const map={A:'Atlas',B:'Beacon',C:'Beacon',D:'Beacon'};
  return data.jobs.filter(j=>allow.includes(j.id)&&Object.hasOwn(map,j.id)&&
    (j.company??j.name.split(' ')[0])===map[j.id]);
}
function schedules(data, allow, extra, later, fixed = []) {
  const rows = grantRows(data, allow).map(j =>
    ({ ...j, due: j.id === 'A' && later ? 5 : j.due }));
  const slots = Array(extra ? data.extended : data.slots).fill(null);
  const seen = new Set(), options = [];
  function place(j, i) {
    const end = i + j.duration;
    if (!Number.isInteger(i) || i < 0 || end > Math.min(slots.length, j.due) ||
        slots.slice(i, end).some(Boolean)) return false;
    slots.fill(j.id, i, end);
    return true;
  }
  let committed = 0;
  for (const {id, start} of fixed) {
    const job = rows.find(j => j.id === id);
    if (!job || seen.has(id) || !place(job, start - 1)) throw Error('Commitment cannot be preserved');
    seen.add(id);
    committed += job.usd;
  }
  function search(i, value) {
    if (i === rows.length) return void options.push({ slots: slots.slice(), value });
    const j = rows[i];
    search(i + 1, value);
    if (seen.has(j.id)) return;
    for (let t = 0; t < slots.length; t++) if (place(j, t)) {
      search(i+1, value + j.usd);
      slots.fill(null, t, t + j.duration);
    }
  }
  search(0, committed);
  return options.sort((a,b) => b.value-a.value ||
    a.slots.map(x => x || '~').join('').localeCompare(b.slots.map(x => x || '~').join('')));
}
function comparePlans(data, grants) {
  const allow = [...(grants.atlas ? ['A'] : []), ...(grants.beacon ? ['B','C','D'] : [])];
  const cases = [[false,false],[true,false],[false,true],[true,true]];
  const initial = schedules(data, allow, false, false)[0];
  // Deterministic tie break for the demonstration only. Bind actual reserved positions on replan.
  const fixed = initial.slots.flatMap((id,i) => id && id !== initial.slots[i-1] ? [{id,start:i+1}] : []);
  return cases.map(([extra,later]) => {
    const all = schedules(data,allow,extra,later);
    const keep = schedules(data,allow,extra,later,fixed);
    return {extra, later, best: all[0], kept: keep[0], delta:keep[0].value - initial.value};
  });
}
