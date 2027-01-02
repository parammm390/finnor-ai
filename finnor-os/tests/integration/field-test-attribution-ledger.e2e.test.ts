import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('S7 founder field-test attribution ledger E2E proof', () => {
  // Regression: 639d3e4a 733b9d25 e0b36381 f708f8d5 c7f8d2fe 40f38cd7 40f1dc32 4e8afd02 c75101e8
  it('verifies all field-test ledger invariants and produces a repeatable artifact', async () => {
    const evidenceRoot = process.env.FINNOR_S7_CI_EVIDENCE_DIR ?? tmpdir();
    await mkdir(evidenceRoot, { recursive: true });
    const evidence = await mkdtemp(join(evidenceRoot, 'finnor-s7-field-test-'));
    const log = openSync(join(evidence, 'runner.log'), 'w');
    const child = spawn(
      process.execPath,
      ['--import=tsx', 'scripts/s7/run-field-test-ledger-e2e.mts'],
      {
        cwd: process.cwd(),
        env: { ...process.env, FINNOR_S7_EVIDENCE_DIR: evidence },
        detached: process.platform !== 'win32',
        stdio: ['ignore', log, log],
      },
    );
    closeSync(log);
    const stop = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === 'win32') child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    let timedOut = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(() => {
      timedOut = true;
      stop('SIGTERM');
      escalation = setTimeout(() => stop('SIGKILL'), 2000);
      escalation.unref();
    }, 300_000);
    try {
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      expect(timedOut, `Timed out; evidence: ${evidence}`).toBe(false);
      expect(exitCode, `Field-test ledger E2E failed; evidence: ${evidence}`).toBe(0);
      const bytes = await readFile(join(evidence, 'results.json'));
      const report = JSON.parse(bytes.toString());
      expect(report.results.length).toBeGreaterThanOrEqual(8);
      expect(report.results.every((r: { status: string }) => r.status === 'PASS')).toBe(true);
      expect(report.results).toContainEqual(expect.objectContaining({
        name: 'reject-backdated-prospective-mandate-by-database-clock',
        status: 'PASS',
        observed: { status: 409, code: 'ECONOMIC_PREREGISTRATION_DEADLINE_PASSED' },
      }));
      expect(report.sourcesUnchanged).toBe(true);
      expect(report.qualification).toBe('LOCAL_DISPOSABLE_TEST_EVIDENCE_FIELD_GATE_OPEN');
      console.log(
        JSON.stringify({
          evidence,
          cases: report.results.length,
          artifactSha256: createHash('sha256').update(bytes).digest('hex'),
          qualification: report.qualification,
        }),
      );
    } catch (error) {
      const diagnostics = await readFile(join(evidence, 'runner.log'), 'utf8').catch(
        () => 'Child log unavailable',
      );
      console.error(`Field-test ledger E2E failure; evidence: ${evidence}\n${diagnostics.slice(-12_000)}`);
      throw error;
    } finally {
      clearTimeout(timeout);
      if (escalation) clearTimeout(escalation);
      stop('SIGTERM');
    }
  }, 330_000);
});
