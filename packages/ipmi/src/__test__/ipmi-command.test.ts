import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildBaseCommand, ipmitoolBin, ipmitoolEnv, withCsvFlag } from '../command.js';
import { createIpmiDevice } from '../device.js';

describe('buildBaseCommand', () => {
  it('emits the canonical argv without a cipher flag when device.cipher is null', () => {
    const d = createIpmiDevice({ ip: '10.0.0.1', username: 'admin', password: 's3cret', port: 623 });
    const cmd = buildBaseCommand(d);
    expect(cmd).toEqual([ipmitoolBin(), '-H', '10.0.0.1', '-U', 'admin', '-E', '-p', '623', '-I', 'lanplus']);
  });

  it('never carries the password, whatever it holds', () => {
    for (const password of ['s3cret', "p@$$ w0rd'\"\\!", '-P', 'x'.repeat(20), '']) {
      const cmd = buildBaseCommand(createIpmiDevice({ ip: '10.0.0.1', username: 'admin', password, cipher: '17' }));
      expect(cmd).not.toContain('-P');
      if (password !== '') expect(cmd.some((arg) => arg.includes(password))).toBe(false);
    }
  });

  it('appends -C<cipher> when device.cipher is set', () => {
    const d = createIpmiDevice({ ip: '10.0.0.1', username: 'u', password: 'p', port: 624, cipher: '3' });
    const cmd = buildBaseCommand(d);
    expect(cmd[cmd.length - 1]).toBe('-C3');
    expect(cmd.slice(-3, -1)).toEqual(['-I', 'lanplus']);
    expect(cmd).toContain('-p');
    expect(cmd[cmd.indexOf('-p') + 1]).toBe('624');
  });
});

describe('ipmitoolEnv', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('hands the password over verbatim in IPMI_PASSWORD and keeps the rest of the environment', () => {
    vi.stubEnv('PATH', '/usr/bin');
    const password = "p@$$ w0rd'\"\\!";
    const env = ipmitoolEnv(password);
    expect(env['IPMI_PASSWORD']).toBe(password);
    expect(env['PATH']).toBe('/usr/bin');
  });

  it('drops an inherited IPMITOOL_PASSWORD, which ipmitool -E would prefer', () => {
    vi.stubEnv('IPMITOOL_PASSWORD', 'stale');
    expect('IPMITOOL_PASSWORD' in ipmitoolEnv('s3cret')).toBe(false);
  });

  it('leaves the environment of this process alone', () => {
    vi.stubEnv('IPMITOOL_PASSWORD', 'stale');
    ipmitoolEnv('s3cret');
    expect(process.env['IPMI_PASSWORD']).toBeUndefined();
    expect(process.env['IPMITOOL_PASSWORD']).toBe('stale');
  });
});

describe('withCsvFlag', () => {
  it('inserts -c immediately after the binary', () => {
    const base = buildBaseCommand(createIpmiDevice({ ip: '10.0.0.1', username: 'u', password: 'p' }));
    const csv = withCsvFlag(base);
    expect(csv[0]).toBe(ipmitoolBin());
    expect(csv[1]).toBe('-c');
    expect(csv.slice(2)).toEqual(base.slice(1));
  });

  it('does not mutate the input array', () => {
    const base = buildBaseCommand(createIpmiDevice({ ip: '10.0.0.1', username: 'u', password: 'p' }));
    const originalLen = base.length;
    withCsvFlag(base);
    expect(base.length).toBe(originalLen);
  });
});
