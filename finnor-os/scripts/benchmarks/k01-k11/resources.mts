import { readFile, readdir } from "node:fs/promises";

export function parseCpuList(value: string): number[] {
  return value.trim().split(",").flatMap(part => {
    const [first, last] = part.split("-").map(Number);
    return Number.isFinite(last) ? Array.from({ length: last - first + 1 }, (_, index) => first + index) : [first];
  });
}

interface ProcessStat { pid: number; parentPid: number; name: string; startTicks: string; userTicks: number; systemTicks: number }
async function processStat(pid: number): Promise<ProcessStat | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const begin = stat.indexOf("("), end = stat.lastIndexOf(")");
    const fields = stat.slice(end + 2).trim().split(/\s+/);
    return { pid, parentPid: Number(fields[1]), name: stat.slice(begin + 1, end), startTicks: fields[19], userTicks: Number(fields[11]), systemTicks: Number(fields[12]) };
  } catch { return null; }
}

/** Sample, do not constrain, the actual process family including the PostgreSQL
 * postmaster (which can be reparented) and transient native Python descendants.
 * RSS sums double-count shared pages and are an upper-bound sum, not private
 * physical memory or an enforced memory allocation. Short-lived processes may
 * start and exit between samples; no peak claim may be based on these samples. */
export async function startFamilySampler(options: {
  rootPid: number; postgresBackendPid: number; intervalMs: number;
  sink: (value: unknown) => void;
}): Promise<{ stop(): Promise<void>; sample(): Promise<void> }> {
  const postgresBackend = await processStat(options.postgresBackendPid);
  const roots = new Set([options.rootPid, ...(postgresBackend ? [postgresBackend.parentPid] : [])]);
  const previous = new Map<string, ProcessStat>();
  let sampling: Promise<void> | null = null;
  async function sample() {
    const entries = (await readdir("/proc")).filter(entry => /^\d+$/.test(entry));
    const stats = (await Promise.all(entries.map(entry => processStat(Number(entry))))).filter((value): value is ProcessStat => value !== null);
    const selected = new Set(roots);
    let grew = true;
    while (grew) { grew = false; for (const stat of stats) if (selected.has(stat.parentPid) && !selected.has(stat.pid)) { selected.add(stat.pid); grew = true; } }
    const processes = await Promise.all(stats.filter(stat => selected.has(stat.pid)).map(async stat => {
      let status = "";
      try { status = await readFile(`/proc/${stat.pid}/status`, "utf8"); } catch { /* process exited during sample */ }
      const rss = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
      const affinity = /^Cpus_allowed_list:\s+(.+)$/m.exec(status);
      const key = `${stat.pid}:${stat.startTicks}`;
      const prior = previous.get(key); previous.set(key, stat);
      return { ...stat, rssBytes: rss ? Number(rss[1]) * 1024 : null, cpuAffinity: affinity ? parseCpuList(affinity[1]) : null,
        deltaUserTicks: prior ? stat.userTicks - prior.userTicks : null, deltaSystemTicks: prior ? stat.systemTicks - prior.systemTicks : null };
    }));
    options.sink({ schema: "finnor.k01-k11.process-family-sample.v1", atMs: Date.now(), intervalMs: options.intervalMs,
      roots: [...roots], processes, rssSumBytes: processes.reduce((sum, row) => sum + (row.rssBytes ?? 0), 0),
      memoryAccounting: "instantaneous_RSS_sum_double_counts_shared_pages_not_enforced_memory_or_peak",
      cpuAccounting: "proc_stat_ticks_actual_process_lifetime_and_between_sample_deltas_CLK_TCK_platform_dependent",
      shortLivedProcessesCanBeMissed: true });
  }
  const timer = setInterval(() => {
    if (sampling) return;
    sampling = sample().finally(() => { sampling = null; });
  }, options.intervalMs);
  await sample();
  return { sample, async stop() { clearInterval(timer); await sampling; await sample(); } };
}
