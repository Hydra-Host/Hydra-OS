// Pins SolProvisioningService.ensureSolEnabled: every IPMI argv, handler call, cache op and log line in order,
// against scripted fakes for the cache, transport and SOL handlers, with the configured command timeout mocked to 17.
import { describe, expect, it, vi } from 'vitest';

import {
  privilegeMeets,
  SolPrerequisiteError,
  SolProvisioningService,
  type IPMIDevice,
  type IPMIResult,
  type SolProvisioningDeps,
} from '../sol-provisioning.service.js';

vi.mock('../../ipmi/ipmi.config.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getIpmiConfig: () => ({
    commandTimeout: 17,
    cipherDetectionList: [],
    cipherCacheDir: '',
    ttlBmcCipher: 0,
    ttlBmcCipherFailure: 0,
  }),
}));

function ok(stdout: string): IPMIResult {
  return { ok: true, stdout, stderr: '', returncode: 0, command: [], cipherUsed: '3', durationMs: 1, timedOut: false };
}

function fail(
  stderr: string,
  extra: { stdout?: string; returncode?: number | null; timedOut?: boolean } = {},
): IPMIResult {
  return {
    ok: false,
    stdout: extra.stdout ?? '',
    stderr,
    returncode: extra.returncode === undefined ? 1 : extra.returncode,
    command: [],
    cipherUsed: '3',
    durationMs: 1,
    timedOut: extra.timedOut ?? false,
  };
}

const CHANNEL_INFO = 'Channel 0x1 info:\n  Channel Medium Type   : 802.3 LAN\n';
const USER_LIST =
  'ID  Name\t     Callin  Link Auth\tIPMI Msg   Channel Priv Limit\n1   \t     true    false      false      NO ACCESS\n2   admin   true    false      true       ADMINISTRATOR\n';
const SOL_ENABLED = 'Set in progress : set-complete\nEnabled         : true\nPrivilege Level : OPERATOR\n';
const SOL_DISABLED = 'Enabled         : false\nPrivilege Level : operator\n';
const PAYLOAD_ENABLED = 'User 2 on channel 1 is enabled\n';
const PAYLOAD_DISABLED = 'User 2 on channel 1 is disabled\n';
const GETACCESS_ADMIN = 'Maximum User IDs     : 10\nPrivilege Level      : ADMINISTRATOR\n';

interface Script {
  cached?: string | null;
  channelInfo?: IPMIResult;
  lanPrint?: Record<string, IPMIResult>;
  userList?: IPMIResult;
  getaccess?: IPMIResult;
  solInfo?: IPMIResult[];
  solSetEnabled?: IPMIResult;
  payloadStatus?: IPMIResult;
  payloadEnable?: IPMIResult;
}

function route(script: Script, argv: readonly string[]): IPMIResult {
  const tail = argv.slice(3).join(' ');
  if (tail === 'channel info 0x0e') return script.channelInfo ?? ok(CHANNEL_INFO);
  if (tail.startsWith('lan print ')) return script.lanPrint?.[tail.slice('lan print '.length)] ?? fail('no lan');
  if (tail.startsWith('user list ')) return script.userList ?? ok(USER_LIST);
  if (tail.startsWith('channel getaccess ')) return script.getaccess ?? ok(GETACCESS_ADMIN);
  return fail('unexpected raw command');
}

function harness(script: Script = {}): { service: SolProvisioningService; events: string[] } {
  const events: string[] = [];
  const solInfoQueue = [...(script.solInfo ?? [])];
  const deps: SolProvisioningDeps = {
    cache: {
      get: async (key, jobId) => {
        events.push(`cache.get ${key} ${String(jobId)}`);
        return script.cached ?? null;
      },
      set: async (key, value, ttl, jobId) => {
        events.push(`cache.set ${key} ${value} ${String(ttl)} ${String(jobId)}`);
        return true;
      },
      delete: async (key, jobId) => {
        events.push(`cache.delete ${key} ${String(jobId)}`);
        return 1;
      },
    },
    getCipher: async (device: IPMIDevice, deviceId?: string | null) => {
      events.push(`cipher ${device.ip} ${device.username} ${device.port} ${String(device.cipher)} ${String(deviceId)}`);
      return '3';
    },
    transport: async (command, password, timeout, opts) => {
      events.push(
        `raw ${command.join(' ')} pw=${password} timeout=${timeout} cipher=${String(opts.cipherUsed)} job=${String(opts.jobId)}`,
      );
      return route(script, command);
    },
    handlers: {
      solInfo: async (device, channel, opts) => {
        events.push(`solInfo ch=${channel} cipher=${String(device.cipher)} timeout=${String(opts.timeout)}`);
        return solInfoQueue.shift() ?? ok(SOL_ENABLED);
      },
      solSetEnabled: async (device, enabled, channel, opts) => {
        events.push(
          `solSetEnabled ${String(enabled)} ch=${channel} cipher=${String(device.cipher)} timeout=${String(opts.timeout)}`,
        );
        return script.solSetEnabled ?? ok('');
      },
      solPayloadStatus: async (device, channel, userId, opts) => {
        events.push(
          `solPayloadStatus ch=${channel} uid=${userId} cipher=${String(device.cipher)} timeout=${String(opts.timeout)}`,
        );
        return script.payloadStatus ?? ok(PAYLOAD_ENABLED);
      },
      solPayloadEnable: async (device, channel, userId, opts) => {
        events.push(
          `solPayloadEnable ch=${channel} uid=${userId} cipher=${String(device.cipher)} timeout=${String(opts.timeout)}`,
        );
        return script.payloadEnable ?? ok('');
      },
    },
    buildBaseCommand: (device) => ['ipmitool', '-H', device.ip],
    logger: {
      info: (message, context) => {
        events.push(`info ${message} job=${String(context?.jobId)}`);
      },
      warning: (message, context) => {
        events.push(`warning ${message} job=${String(context?.jobId)}`);
      },
      debug: (message, context) => {
        events.push(`debug ${message} job=${String(context?.jobId)}`);
      },
    },
  };
  return { service: new SolProvisioningService('job-7', deps), events };
}

const ARGS = { deviceId: 'dev-1', bmcIp: '10.0.0.9', username: 'admin', password: 'secret' };
const RAW = 'raw ipmitool -H 10.0.0.9';
const RAW_TAIL = 'pw=secret timeout=17 cipher=3 job=job-7';
const KEY = 'device:dev-1:ipmi:lan_channel';

describe('SolProvisioningService behaviour pins', () => {
  it('runs the full already-satisfied sequence with the configured timeout everywhere', async () => {
    const { service, events } = harness();

    const out = await service.ensureSolEnabled(ARGS);

    expect(out).toEqual({
      channel: 1,
      user_id: 2,
      privilege: 'ADMINISTRATOR',
      channel_sol_was_enabled: true,
      user_payload_was_enabled: true,
      actions: [],
    });
    expect(events).toEqual([
      'cipher 10.0.0.9 admin 623 null dev-1',
      `cache.get ${KEY} job-7`,
      `${RAW} channel info 0x0e ${RAW_TAIL}`,
      `debug channel info 0x0e result: ok=true stdout=${JSON.stringify(CHANNEL_INFO)} job=job-7`,
      `cache.set ${KEY} 1 86400 job-7`,
      'info LAN channel for 10.0.0.9: 1 job=job-7',
      'solInfo ch=1 cipher=3 timeout=17',
      `debug sol info output:\n${SOL_ENABLED} job=job-7`,
      'info Channel SOL already enabled, skipping job=job-7',
      `${RAW} user list 1 ${RAW_TAIL}`,
      `debug user list output:\n${USER_LIST} job=job-7`,
      "info IPMI user 'admin' has user ID 2 job=job-7",
      'solPayloadStatus ch=1 uid=2 cipher=3 timeout=17',
      `debug sol payload status output: ${PAYLOAD_ENABLED} job=job-7`,
      'info User SOL payload already enabled, skipping job=job-7',
      `${RAW} channel getaccess 1 2 ${RAW_TAIL}`,
      `debug channel getaccess output:\n${GETACCESS_ADMIN} job=job-7`,
      'info User privilege ADMINISTRATOR meets SOL minimum OPERATOR job=job-7',
      'info All SOL prerequisites already satisfied, no changes made job=job-7',
    ]);
    expect(SolProvisioningService.CACHE_TTL_SECONDS).toBe(86400);
  });

  it('short-circuits discovery on a cache hit and writes nothing back', async () => {
    const { service, events } = harness({ cached: ' 6 ' });

    const out = await service.ensureSolEnabled(ARGS);

    expect(out.channel).toBe(6);
    expect(events.slice(0, 5)).toEqual([
      'cipher 10.0.0.9 admin 623 null dev-1',
      `cache.get ${KEY} job-7`,
      'debug Cached LAN channel for device dev-1:  6  job=job-7',
      'info LAN channel for 10.0.0.9: 6 job=job-7',
      'solInfo ch=6 cipher=3 timeout=17',
    ]);
    expect(events.filter((e) => e.startsWith('cache.set'))).toEqual([]);
    expect(events.filter((e) => e.includes('channel info 0x0e'))).toEqual([]);
  });

  it('rejects a non-integer cached channel with a plain Error', async () => {
    const { service } = harness({ cached: 'abc' });

    const err = await service.ensureSolEnabled(ARGS).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SolPrerequisiteError);
    expect(err).toHaveProperty('message', "invalid integer: 'abc'");
  });

  it('skips the cache entirely when the device id is null', async () => {
    const { service, events } = harness({ cached: '6' });

    const out = await service.ensureSolEnabled({ ...ARGS, deviceId: null });

    expect(out.channel).toBe(1);
    expect(events[0]).toBe('cipher 10.0.0.9 admin 623 null null');
    expect(events.filter((e) => e.startsWith('cache.'))).toEqual([]);
  });

  it('falls back from channel info to lan print iteration in order and caches the match', async () => {
    const { service, events } = harness({
      channelInfo: fail('Invalid command'),
      lanPrint: {
        '1': ok('IP Address Source : DHCP\nIP Address        : 10.0.0.1\n'),
        '3': ok('Set in Progress : Set Complete\r\nIP Address      : 10.0.0.9\r\n'),
      },
    });

    const out = await service.ensureSolEnabled(ARGS);

    expect(out.channel).toBe(3);
    expect(events.slice(1, 10)).toEqual([
      `cache.get ${KEY} job-7`,
      `${RAW} channel info 0x0e ${RAW_TAIL}`,
      'debug channel info 0x0e result: ok=false stdout="" job=job-7',
      'warning channel info 0x0e failed; falling back to lan print iteration job=job-7',
      `${RAW} lan print 1 ${RAW_TAIL}`,
      `${RAW} lan print 2 ${RAW_TAIL}`,
      `${RAW} lan print 3 ${RAW_TAIL}`,
      'debug lan print matched channel 3 to 10.0.0.9 job=job-7',
      `cache.set ${KEY} 3 86400 job-7`,
    ]);
  });

  it('treats an unparsable channel info reply as a miss', async () => {
    const { service, events } = harness({
      channelInfo: ok('garbage'),
      lanPrint: { '1': ok('IP Address : 10.0.0.9\n') },
    });

    const out = await service.ensureSolEnabled(ARGS);

    expect(out.channel).toBe(1);
    expect(events).toContain('warning channel info 0x0e failed; falling back to lan print iteration job=job-7');
  });

  it('parses a hex channel number from channel info', async () => {
    const { service } = harness({ channelInfo: ok('Channel 0xB info:\n') });

    const out = await service.ensureSolEnabled(ARGS);

    expect(out.channel).toBe(11);
  });

  it('tries every fallback channel then throws when discovery fails', async () => {
    const { service, events } = harness({ channelInfo: fail('nope') });

    const err = await service.ensureSolEnabled({ ...ARGS, deviceId: null }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SolPrerequisiteError);
    expect(err).toHaveProperty(
      'message',
      "Unable to discover LAN channel for 10.0.0.9. Both 'channel info 0x0e' and 'lan print' iteration failed.",
    );
    expect(err).toHaveProperty('name', 'SolPrerequisiteError');
    expect(events.filter((e) => e.startsWith(`${RAW} lan print `)).map((e) => e.split(' ')[6])).toEqual([
      '1',
      '2',
      '3',
      '6',
      '7',
      '8',
      '0',
    ]);
  });

  it('enables channel SOL and the user payload when both are disabled', async () => {
    const { service, events } = harness({ solInfo: [ok(SOL_DISABLED)], payloadStatus: ok(PAYLOAD_DISABLED) });

    const out = await service.ensureSolEnabled(ARGS);

    expect(out).toEqual({
      channel: 1,
      user_id: 2,
      privilege: 'ADMINISTRATOR',
      channel_sol_was_enabled: false,
      user_payload_was_enabled: false,
      actions: ['Enabled SOL on channel 1', 'Enabled SOL payload for user 2 on channel 1'],
    });
    expect(events.slice(6)).toEqual([
      'solInfo ch=1 cipher=3 timeout=17',
      `debug sol info output:\n${SOL_DISABLED} job=job-7`,
      'solSetEnabled true ch=1 cipher=3 timeout=17',
      'info Enabled SOL on channel 1 job=job-7',
      `${RAW} user list 1 ${RAW_TAIL}`,
      `debug user list output:\n${USER_LIST} job=job-7`,
      "info IPMI user 'admin' has user ID 2 job=job-7",
      'solPayloadStatus ch=1 uid=2 cipher=3 timeout=17',
      `debug sol payload status output: ${PAYLOAD_DISABLED} job=job-7`,
      'solPayloadEnable ch=1 uid=2 cipher=3 timeout=17',
      'info Enabled SOL payload for user 2 on channel 1 job=job-7',
      `${RAW} channel getaccess 1 2 ${RAW_TAIL}`,
      `debug channel getaccess output:\n${GETACCESS_ADMIN} job=job-7`,
      'info User privilege ADMINISTRATOR meets SOL minimum OPERATOR job=job-7',
      'info SOL prerequisites configured: ["Enabled SOL on channel 1","Enabled SOL payload for user 2 on channel 1"] job=job-7',
    ]);
  });

  it('falls back to an unconditional payload enable on unsupported firmware', async () => {
    const { service, events } = harness({ payloadStatus: fail('Invalid command') });

    const out = await service.ensureSolEnabled(ARGS);

    expect(out.user_payload_was_enabled).toBe(false);
    expect(out.actions).toEqual(['Enabled SOL payload for user 2 on channel 1 (firmware fallback)']);
    const from = events.indexOf('solPayloadStatus ch=1 uid=2 cipher=3 timeout=17');
    expect(events.slice(from, from + 5)).toEqual([
      'solPayloadStatus ch=1 uid=2 cipher=3 timeout=17',
      'debug sol payload status not supported on this firmware: Invalid command job=job-7',
      'warning sol payload status not supported; enabling unconditionally job=job-7',
      'solPayloadEnable ch=1 uid=2 cipher=3 timeout=17',
      'info Enabled SOL payload for user 2 on channel 1 job=job-7',
    ]);
  });

  it('treats an unparsable payload status as unknown and enables unconditionally', async () => {
    const { service, events } = harness({ payloadStatus: ok('weird') });

    const out = await service.ensureSolEnabled(ARGS);

    expect(out.actions).toEqual(['Enabled SOL payload for user 2 on channel 1 (firmware fallback)']);
    expect(events).toContain('warning Could not parse sol payload status output; treating as unknown: weird job=job-7');
  });

  it('matches unsupported firmware on stdout when stderr is empty', async () => {
    const { service } = harness({ payloadStatus: fail('', { stdout: 'Unknown payload' }) });

    const out = await service.ensureSolEnabled(ARGS);

    expect(out.actions).toEqual(['Enabled SOL payload for user 2 on channel 1 (firmware fallback)']);
  });

  const failures: [Script, string][] = [
    [{ solInfo: [fail('boom')] }, 'Failed to read SOL info on channel 1: boom'],
    [
      { solInfo: [ok('Privilege Level : USER\n')] },
      'Could not parse SOL enabled state from sol info output on channel 1',
    ],
    [{ solInfo: [ok('Enabled : true\n')] }, 'Could not parse SOL privilege level from sol info output on channel 1'],
    [{ solInfo: [ok(SOL_DISABLED)], solSetEnabled: fail('denied') }, 'Failed to enable SOL on channel 1: denied'],
    [{ payloadStatus: fail('bad thing') }, 'Failed to read SOL payload status for user 2 on channel 1: bad thing'],
    [
      { payloadStatus: ok(PAYLOAD_DISABLED), payloadEnable: fail('', { timedOut: true }) },
      'Failed to enable SOL payload for user 2 on channel 1: Command timed out',
    ],
    [{ userList: fail('') }, 'Failed to list users on channel 1: Command failed (rc=1)'],
    [{ userList: fail('', { returncode: null }) }, 'Failed to list users on channel 1: Command failed (rc=null)'],
    [{ getaccess: fail('nope') }, 'Failed to read user access for user 2 on channel 1: nope'],
    [
      { getaccess: ok('Maximum User IDs : 10\n') },
      'Could not parse privilege level from channel getaccess output for user 2 on channel 1',
    ],
  ];

  it.each(failures)('throws SolPrerequisiteError for %#', async (script, message) => {
    const { service } = harness(script);

    const err = await service.ensureSolEnabled({ ...ARGS, deviceId: null }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SolPrerequisiteError);
    expect(err).toHaveProperty('message', message);
  });

  it('throws when the user is not in the list', async () => {
    const { service } = harness({ userList: ok('ID  Name\n3   other   true   false\n4   true    admin\n') });

    await expect(service.ensureSolEnabled(ARGS)).rejects.toThrow(
      new SolPrerequisiteError("User 'admin' not found in user list on channel 1"),
    );
  });

  it('throws when several user ids match', async () => {
    const { service } = harness({ userList: ok('ID  Name\n2   admin   true\n5   admin   false\n') });

    await expect(service.ensureSolEnabled(ARGS)).rejects.toThrow(
      new SolPrerequisiteError("Multiple user IDs matched 'admin' on channel 1: [2,5]"),
    );
  });

  it('finds the user id on a line with a single trailing column', async () => {
    const { service } = harness({ userList: ok('ID  Name\nx   admin\n9   admin\n') });

    const out = await service.ensureSolEnabled(ARGS);

    expect(out.user_id).toBe(9);
  });

  it('throws when the user privilege is below the SOL minimum', async () => {
    const { service, events } = harness({ getaccess: ok('Privilege Level : user\n') });

    const err = await service.ensureSolEnabled(ARGS).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SolPrerequisiteError);
    expect(err).toHaveProperty(
      'message',
      "User 'admin' privilege USER is below the channel SOL minimum OPERATOR. Elevate the user's privilege manually before retrying.",
    );
    expect(events.some((e) => e.includes('meets SOL minimum'))).toBe(false);
  });

  it('accepts a privilege equal to the SOL minimum', async () => {
    const { service } = harness({ getaccess: ok('Privilege Level : OPERATOR\n') });

    const out = await service.ensureSolEnabled(ARGS);

    expect(out.privilege).toBe('OPERATOR');
  });

  it('ranks privileges through privilegeMeets', () => {
    expect(privilegeMeets('administrator', 'OPERATOR')).toBe(true);
    expect(privilegeMeets('OPERATOR', 'operator')).toBe(true);
    expect(privilegeMeets('USER', 'OPERATOR')).toBe(false);
    expect(privilegeMeets('CALLBACK', 'USER')).toBe(false);
    expect(privilegeMeets('OEM', 'OEM')).toBe(true);
    expect(privilegeMeets('USER', 'OEM')).toBe(true);
  });

  it.each(['Invalid channel: 7', 'Parameter out of range'])(
    'clears the cached channel and retries once on "%s"',
    async (stderr) => {
      const { service, events } = harness({ cached: '7', solInfo: [fail(stderr)] });

      const out = await service.ensureSolEnabled(ARGS);

      expect(out.channel).toBe(7);
      const warnAt = events.indexOf(
        `warning SOL prerequisite error may be stale channel cache; clearing and retrying: Failed to read SOL info on channel 7: ${stderr} job=job-7`,
      );
      expect(warnAt).toBeGreaterThan(0);
      expect(events.slice(warnAt + 1, warnAt + 3)).toEqual([`cache.delete ${KEY} job-7`, `cache.get ${KEY} job-7`]);
      expect(events.filter((e) => e.startsWith('cipher'))).toHaveLength(1);
    },
  );

  it('retries without touching the cache when the device id is null', async () => {
    const { service, events } = harness({ solInfo: [fail('Invalid channel')] });

    await service.ensureSolEnabled({ ...ARGS, deviceId: null });

    expect(events.filter((e) => e.startsWith('cache.'))).toEqual([]);
    expect(events.filter((e) => e.startsWith('solInfo'))).toHaveLength(2);
  });

  it('does not retry a second stale-channel failure', async () => {
    const { service } = harness({ solInfo: [fail('Invalid channel'), fail('Invalid channel again')] });

    await expect(service.ensureSolEnabled(ARGS)).rejects.toThrow(
      new SolPrerequisiteError('Failed to read SOL info on channel 1: Invalid channel again'),
    );
  });

  it('does not retry an unrelated prerequisite error', async () => {
    const { service, events } = harness({ solInfo: [fail('busy')] });

    await expect(service.ensureSolEnabled(ARGS)).rejects.toThrow('Failed to read SOL info on channel 1: busy');
    expect(events.filter((e) => e.startsWith('solInfo'))).toHaveLength(1);
  });

  it('uses the given port and rejects a non-finite one', async () => {
    const { service, events } = harness();

    await service.ensureSolEnabled({ ...ARGS, port: '624.9' });
    await expect(service.ensureSolEnabled({ ...ARGS, port: 'abc' })).rejects.toThrow(
      new TypeError('port must be a finite number, received: abc'),
    );

    expect(events[0]).toBe('cipher 10.0.0.9 admin 624 null dev-1');
  });
});
