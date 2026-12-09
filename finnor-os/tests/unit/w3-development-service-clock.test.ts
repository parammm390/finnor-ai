import { spawn } from 'node:child_process';
import { on } from 'node:events';
import { expect, it } from 'vitest';
import { serviceClockSchema } from '../../apps/api/development-service-clock';

const probe = `
import { installServiceClockControl } from './apps/api/development-service-clock.ts';
import { serviceNow } from './packages/private-equity/src/real-world-service/identity.ts';
installServiceClockControl(() => process.argv[1] !== 'busy');
process.on('message', () => process.send({ service: serviceNow(), wall: Date.now() }));
process.send('ready');
`;

function startProbe(state: 'idle' | 'busy' = 'idle', environment = 'staging') {
  const child = spawn(process.execPath, ['--import=tsx', '--input-type=module', '-e', probe, state], {
    env: { ...process.env, NODE_ENV: 'test', FINNOR_ENVIRONMENT: environment,
      FINNOR_W3_PROFILE: 'ordinary_disposable', AUTH_DEV_BYPASS: '0' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const messages = on(child, 'message', { close: ['disconnect'], signal: AbortSignal.timeout(5_000) });
  let diagnostics = '';
  child.stderr!.on('data', chunk => { diagnostics += chunk.toString(); });
  const close = new Promise<{ code: number | null; diagnostics: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code, diagnostics }));
  });
  return { child, messages, close };
}

it('advances the service owner on one physical child and leaves wall time alone', async () => {
  const { child, messages, close } = startProbe();
  try {
    expect((await messages.next()).value?.[0]).toBe('ready');
    for (const [index, at] of ['2050-10-01T00:00:00.000Z', '2050-10-02T00:00:00.000Z'].entries()) {
      const advance = { schema: serviceClockSchema, revision: index + 1, at };
      child.send(advance);
      expect((await messages.next()).value?.[0]).toEqual({ ...advance, pid: child.pid });
      const [observed] = (await messages.next()).value!;
      expect(observed.service).toBe(Date.parse(at));
      expect(Math.abs(observed.wall - Date.now())).toBeLessThan(2_000);
    }
  } finally {
    await messages.return?.();
    child.kill('SIGTERM');
    await close;
  }
});

it.each([
  ['busy', 'staging', 1, 'W3_SERVICE_CLOCK_REQUIRES_IDLE_API'],
  ['idle', 'staging', 2, 'W3_SERVICE_CLOCK_UPDATE_INVALID'],
  ['idle', 'production', 1, 'W3_SERVICE_CLOCK_DISPOSABLE_PIPE_REQUIRED'],
] as const)('refuses a %s child update in %s at revision %s', async (state, environment, revision, code) => {
  const { child, messages, close } = startProbe(state, environment);
  try {
    if (environment === 'staging') {
      expect((await messages.next()).value?.[0]).toBe('ready');
      child.send({ schema: serviceClockSchema, revision, at: '2050-10-01T00:00:00.000Z' });
    }
    expect((await messages.next()).done).toBe(true);
    expect(await close).toEqual({ code: 1, diagnostics: expect.stringContaining(code) });
  } finally {
    await messages.return?.();
    if (child.exitCode === null) child.kill('SIGTERM');
    await close;
  }
});
