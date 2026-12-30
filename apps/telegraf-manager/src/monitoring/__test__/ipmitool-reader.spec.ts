// proves the manager runs ipmitool itself with credentials that the zone controller unsealed, detects the cipher suite once per
// device, backs off a bmc no suite works on, and reports each outcome to the ipmi tier tracker
import type { IPMIResult } from '@repo/ipmi';
import { describe, expect, it, vi } from 'vitest';

import { IpmitoolReader } from '../ipmitool-reader';

const CREDS = { bmcIp: '10.0.0.5', username: 'admin', password: 's3cret' };

function result(ok: boolean, stdout = ''): IPMIResult {
  return {
    ok,
    stdout,
    stderr: ok ? '' : 'Unable to establish IPMI v2 / RMCP+ session',
    returncode: ok ? 0 : 1,
    command: [],
    cipherUsed: null,
    durationMs: 1,
    timedOut: false,
  };
}

function setup(cipher: { found: boolean; cipher: string | null } = { found: true, cipher: '17' }) {
  let now = 1_000;
  const run = vi.fn().mockResolvedValue(result(true, 'System Power : on'));
  const detectCipher = vi.fn().mockResolvedValue(cipher);
  const creds = { get: vi.fn().mockResolvedValue(CREDS) };
  const tiers = { record: vi.fn() };
  const reader = new IpmitoolReader(creds, tiers, { run, detectCipher, now: () => now });
  return { reader, run, detectCipher, creds, tiers, advance: (ms: number) => (now += ms) };
}

describe('IpmitoolReader', () => {
  it('runs the command against the bmc with the unsealed credentials and the detected cipher', async () => {
    const { reader, run, tiers } = setup();

    const out = await reader.read('dev-1', ['chassis', 'status'], false);

    expect(out).toBe('System Power : on');
    const [argv, password, timeout] = run.mock.calls[0] ?? [];
    expect(argv.slice(1)).toEqual(
      ['-H', '10.0.0.5', '-U', 'admin', '-E', '-p', '623', '-I', 'lanplus', '-C17', 'chassis', 'status'],
    );
    expect(password).toBe('s3cret');
    expect(timeout).toBe(30);
    expect(tiers.record).toHaveBeenCalledWith('dev-1', 'success', 1_000);
  });

  it('asks for csv output only when the task says its parser reads csv', async () => {
    const { reader, run } = setup();

    await reader.read('dev-1', ['sensor', 'list'], true);

    expect(run.mock.calls[0]?.[0][1]).toBe('-c');
    expect(run.mock.calls[0]?.[0].slice(-2)).toEqual(['sensor', 'list']);

    await reader.read('dev-1', ['chassis', 'status'], false);

    expect(run.mock.calls[1]?.[0]).not.toContain('-c');
  });

  it('detects the cipher once for commands that run side by side and for later scrapes', async () => {
    const { reader, detectCipher } = setup();

    await Promise.all([reader.read('dev-1', ['chassis', 'status'], false), reader.read('dev-1', ['sensor', 'list'], true)]);
    await reader.read('dev-1', ['fru', 'print'], false);

    expect(detectCipher).toHaveBeenCalledTimes(1);
  });

  it('returns null without running ipmitool when the zone controller has no credentials', async () => {
    const { reader, run, detectCipher, creds, tiers } = setup();
    creds.get.mockResolvedValue(null);

    expect(await reader.read('dev-1', ['chassis', 'status'], false)).toBeNull();
    expect(detectCipher).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(tiers.record).not.toHaveBeenCalled();
  });

  it('reports a failed command as unreachable', async () => {
    const { reader, run, tiers } = setup();
    run.mockResolvedValue(result(false));

    expect(await reader.read('dev-1', ['chassis', 'status'], false)).toBeNull();
    expect(tiers.record).toHaveBeenCalledWith('dev-1', 'unreachable', 1_000);
  });

  it('detects the cipher again after three commands in a row fail with the cached one, and not after one', async () => {
    const { reader, run, detectCipher } = setup();
    await reader.read('dev-1', ['chassis', 'status'], false);

    run.mockResolvedValueOnce(result(false));
    await reader.read('dev-1', ['chassis', 'status'], false);
    await reader.read('dev-1', ['chassis', 'status'], false);
    expect(detectCipher).toHaveBeenCalledTimes(1);

    run.mockResolvedValue(result(false));
    for (let i = 0; i < 3; i++) await reader.read('dev-1', ['chassis', 'status'], false);
    expect(detectCipher).toHaveBeenCalledTimes(1);

    detectCipher.mockResolvedValue({ found: true, cipher: '3' });
    run.mockResolvedValue(result(true, 'System Power : on'));
    await reader.read('dev-1', ['chassis', 'status'], false);
    expect(detectCipher).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.at(-1)?.[0]).toContain('-C3');
  });

  it('leaves a bmc no cipher works on alone for ten minutes, then probes it again', async () => {
    const { reader, run, detectCipher, tiers, advance } = setup({ found: false, cipher: null });

    expect(await reader.read('dev-1', ['chassis', 'status'], false)).toBeNull();
    advance(599_000);
    expect(await reader.read('dev-1', ['chassis', 'status'], false)).toBeNull();
    expect(detectCipher).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    expect(tiers.record).toHaveBeenLastCalledWith('dev-1', 'unreachable', 600_000);

    advance(2_000);
    detectCipher.mockResolvedValue({ found: true, cipher: null });
    expect(await reader.read('dev-1', ['chassis', 'status'], false)).toBe('System Power : on');
    expect(detectCipher).toHaveBeenCalledTimes(2);
  });
});
