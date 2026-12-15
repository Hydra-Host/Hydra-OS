// Pins PowerManagementService: every IPMI operation, poll, sleep and log line in order for each public method,
// against scripted fakes and a fake clock that only the sleeper (and optionally each status read) advances.
import { describe, expect, it } from 'vitest';

import { bmcCredentials } from '../../../common/bmc.types';
import {
  type IpmiDeviceLike,
  type IpmiResultLike,
  type PowerManagementDeps,
  PowerManagementError,
  PowerManagementService,
  PowerManagementServiceFactory,
} from '../power-management.service';

interface FakeDevice extends IpmiDeviceLike {
  readonly cipher: string | null;
}

function ipmi(ok: boolean, stdout = '', error = ''): IpmiResultLike {
  return { ok, stdout, stderr: error, error };
}

interface Script {
  reachable?: boolean;
  pings?: boolean[];
  cipher?: [boolean, string | null];
  power?: IpmiResultLike[];
  statuses?: string[];
  statusAdvance?: number;
  bootParam?: IpmiResultLike;
  retryResult?: Record<string, unknown>;
  retryAdvance?: number;
}

const WALL_START_MS = 1_700_000_000_000;

function harness(script: Script = {}): {
  service: PowerManagementService;
  deps: PowerManagementDeps;
  events: string[];
} {
  const events: string[] = [];
  let t = 0;
  const statuses = [...(script.statuses ?? [])];
  const lastStatus = script.statuses?.[script.statuses.length - 1] ?? 'on';
  const pings = [...(script.pings ?? [])];
  const power = [...(script.power ?? [])];

  function makeDevice(ip: string, username: string, password: string, cipher: string | null): FakeDevice {
    return {
      ip,
      username,
      password,
      cipher,
      withCipher(next) {
        events.push(`withCipher ${String(next)}`);
        return makeDevice(ip, username, password, next);
      },
    };
  }

  function cipherOf(device: IpmiDeviceLike): string {
    return 'cipher' in device ? String(device.cipher) : 'none';
  }

  const deps: PowerManagementDeps = {
    deviceFactory: {
      create: (args) => {
        events.push(`create ${args.ip} ${args.username} ${args.password} ${args.jobId}`);
        return makeDevice(args.ip, args.username, args.password, null);
      },
    },
    cipherResolver: {
      resolveCipher: async (device, deviceId) => {
        events.push(`resolveCipher ${device.ip} cipher=${cipherOf(device)} ${String(deviceId)}`);
        return script.cipher ?? [true, '3'];
      },
    },
    pinger: {
      ping: async (bmcIp, opts) => {
        events.push(`ping ${bmcIp} ${opts.jobId}`);
        return pings.shift() ?? false;
      },
      pingWithRetry: async (bmcIp, opts) => {
        events.push(`pingWithRetry ${bmcIp} ${opts.jobId}`);
        return script.reachable ?? true;
      },
    },
    powerHandlers: {
      power: async (device, operation) => {
        events.push(`power ${operation} cipher=${cipherOf(device)}`);
        return power.shift() ?? ipmi(true, 'Chassis Power is on');
      },
      powerStatus: async (device) => {
        events.push(`powerStatus cipher=${cipherOf(device)}`);
        t += script.statusAdvance ?? 0;
        return statuses.shift() ?? lastStatus;
      },
      getBootParam: async (device, paramId) => {
        events.push(`getBootParam ${paramId} cipher=${cipherOf(device)}`);
        return script.bootParam ?? ipmi(true, 'Boot Device Selector : Force PXE');
      },
    },
    retry: {
      performIpmiWithRetry: async (device, operation, jobId, opts) => {
        events.push(`retry ${operation} ${jobId} ${JSON.stringify(opts)} cipher=${cipherOf(device)}`);
        t += script.retryAdvance ?? 0;
        return script.retryResult ?? { result: 'success', response: 'ok' };
      },
    },
    logger: {
      info: async (message, context) => {
        events.push(`info ${message} job=${String(context?.jobId)}`);
      },
      warning: async (message, context) => {
        events.push(`warning ${message} job=${String(context?.jobId)}`);
      },
      error: async (message, context) => {
        events.push(`error ${message} job=${String(context?.jobId)}`);
      },
    },
    sleeper: {
      sleep: async (seconds) => {
        events.push(`sleep ${seconds}`);
        t += seconds;
      },
    },
    clock: {
      monotonic: () => t,
      now: () => WALL_START_MS + t * 1000,
    },
  };
  return { service: new PowerManagementService('job-7', deps), deps, events };
}

const CREDS = bmcCredentials('10.0.0.9', 'admin', 'secret');
const RESOLVE = [
  'pingWithRetry 10.0.0.9 job-7',
  'create 10.0.0.9 admin secret job-7',
  'resolveCipher 10.0.0.9 cipher=null null',
  'withCipher 3',
];

async function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (e: unknown) => e,
  );
}

describe('PowerManagementService behaviour pins: device resolution', () => {
  it('validates credentials on the first good status read', async () => {
    const { service, events } = harness();

    expect(await service.validateCredentials(CREDS)).toEqual({ ipmi_valid: true });
    expect(events).toEqual([
      ...RESOLVE,
      'info IPMI credential validation attempt 1/2 for 10.0.0.9 job=job-7',
      'power status cipher=3',
      'info IPMI credential validation succeeded on attempt 1 job=job-7',
    ]);
  });

  it('retries validation with a 5s sleep between attempts and throws after the last', async () => {
    const { service, events } = harness({
      power: [ipmi(false, '', 'e1'), ipmi(false, '', 'e2'), ipmi(false, '', 'e3')],
    });

    const err = await caught(service.validateCredentials(CREDS, { maxRetries: 3 }));

    expect(err).toBeInstanceOf(PowerManagementError);
    expect(err).toHaveProperty('message', 'IPMI credential validation failed');
    expect(err).toHaveProperty('name', 'PowerManagementError');
    expect(events.slice(RESOLVE.length)).toEqual([
      'info IPMI credential validation attempt 1/3 for 10.0.0.9 job=job-7',
      'power status cipher=3',
      'warning IPMI validation attempt 1 failed: e1 job=job-7',
      'sleep 5',
      'info IPMI credential validation attempt 2/3 for 10.0.0.9 job=job-7',
      'power status cipher=3',
      'warning IPMI validation attempt 2 failed: e2 job=job-7',
      'sleep 5',
      'info IPMI credential validation attempt 3/3 for 10.0.0.9 job=job-7',
      'power status cipher=3',
      'warning IPMI validation attempt 3 failed: e3 job=job-7',
      'error IPMI credential validation failed after 3 attempts job=job-7',
    ]);
  });

  it('succeeds on a later attempt', async () => {
    const { service, events } = harness({ power: [ipmi(false, '', 'e1')] });

    expect(await service.validateCredentials(CREDS)).toEqual({ ipmi_valid: true });
    expect(events.slice(-2)).toEqual([
      'power status cipher=3',
      'info IPMI credential validation succeeded on attempt 2 job=job-7',
    ]);
  });

  it('logs and throws when the BMC is unreachable', async () => {
    const { service, events } = harness({ reachable: false });

    const err = await caught(service.powerStatus(CREDS));

    expect(err).toBeInstanceOf(PowerManagementError);
    expect(err).toHaveProperty('message', 'IPMI ping failed - IP 10.0.0.9 is not reachable');
    expect(events).toEqual([
      'pingWithRetry 10.0.0.9 job-7',
      'error IPMI ping failed - IP 10.0.0.9 is not reachable job=job-7',
    ]);
  });

  it('reuses the cached device across methods for the same credentials', async () => {
    const { service, events } = harness({ statuses: ['off'] });

    await service.powerStatus(CREDS);
    await service.powerOff(CREDS);
    await service.validateCredentials(bmcCredentials(' 10.0.0.9 ', 'admin', 'secret'));

    expect(events.filter((e) => RESOLVE.includes(e))).toEqual(RESOLVE);
  });

  it('re-resolves when the password changes', async () => {
    const { service, events } = harness();

    await service.powerStatus(CREDS);
    await service.powerStatus(bmcCredentials('10.0.0.9', 'admin', 'rotated'));

    expect(events.filter((e) => e.startsWith('create'))).toEqual([
      'create 10.0.0.9 admin secret job-7',
      'create 10.0.0.9 admin rotated job-7',
    ]);
  });

  it('uses but does not cache a device whose cipher detection failed', async () => {
    const { service, events } = harness({ cipher: [false, null] });

    await service.powerStatus(CREDS);
    await service.powerStatus(CREDS);

    const firstCall = [
      'pingWithRetry 10.0.0.9 job-7',
      'create 10.0.0.9 admin secret job-7',
      'resolveCipher 10.0.0.9 cipher=null null',
      'withCipher null',
      'warning Cipher detection failed for 10.0.0.9; not caching device job=job-7',
      'powerStatus cipher=null',
    ];
    expect(events).toEqual([...firstCall, ...firstCall]);
  });
});

describe('PowerManagementService behaviour pins: power off', () => {
  it('returns early when already off', async () => {
    const { service, events } = harness({ statuses: ['off'] });

    expect(await service.powerOff(CREDS)).toEqual({ power_state: 'off', already_off: true });
    expect(events.slice(RESOLVE.length)).toEqual(['powerStatus cipher=3', 'info Server already powered off job=job-7']);
  });

  it('sends a soft power off with three retries', async () => {
    const { service, events } = harness();

    expect(await service.powerOff(CREDS)).toEqual({ power_state: 'off', method: 'soft' });
    expect(events.slice(RESOLVE.length)).toEqual([
      'powerStatus cipher=3',
      'info Sending graceful power off (ACPI soft shutdown) job=job-7',
      'retry soft job-7 {"maxRetries":3} cipher=3',
    ]);
  });

  it('verifies a soft shutdown by polling with the default interval', async () => {
    const { service, events } = harness({ statuses: ['on', 'on', 'off'] });

    expect(await service.verifyPowerOff(CREDS)).toEqual({
      verified: true,
      elapsed_seconds: 20,
      method: 'soft',
      powered_off_at_ms: WALL_START_MS + 20_000,
    });
    expect(events.slice(RESOLVE.length)).toEqual([
      'info Verifying power off (soft timeout 90s) job=job-7',
      'powerStatus cipher=3',
      'sleep 10',
      'powerStatus cipher=3',
      'sleep 10',
      'powerStatus cipher=3',
      'info Power off verified after 20s (soft shutdown) job=job-7',
    ]);
  });

  it('escalates to a hard power off after the soft timeout', async () => {
    const { service, events } = harness({ statuses: ['on', 'on', 'on', 'off'] });

    expect(await service.verifyPowerOff(CREDS, { softTimeout: 20, hardTimeout: 20, pollInterval: 10 })).toEqual({
      verified: true,
      elapsed_seconds: 30,
      method: 'hard',
      powered_off_at_ms: WALL_START_MS + 30_000,
    });
    expect(events.slice(RESOLVE.length)).toEqual([
      'info Verifying power off (soft timeout 20s) job=job-7',
      'powerStatus cipher=3',
      'sleep 10',
      'powerStatus cipher=3',
      'sleep 10',
      'warning Soft shutdown timed out, escalating to hard power off job=job-7',
      'retry off job-7 {"maxRetries":3} cipher=3',
      'powerStatus cipher=3',
      'sleep 10',
      'powerStatus cipher=3',
      'info Power off verified after 30s (hard shutdown) job=job-7',
    ]);
  });

  it('throws after the default soft and hard windows elapse', async () => {
    const { service, events } = harness();

    const err = await caught(service.verifyPowerOff(CREDS));

    expect(err).toBeInstanceOf(PowerManagementError);
    expect(err).toHaveProperty('message', 'Server did not power off after 120s (soft + hard)');
    expect(events.filter((e) => e.startsWith('powerStatus'))).toHaveLength(12);
    expect(events.filter((e) => e.startsWith('sleep'))).toEqual(Array.from({ length: 12 }, () => 'sleep 10'));
    expect(events.indexOf('retry off job-7 {"maxRetries":3} cipher=3')).toBe(RESOLVE.length + 1 + 18 + 1);
  });

  it('measures both windows on the clock, not by poll count', async () => {
    const { service, events } = harness({ statusAdvance: 15 });

    const err = await caught(service.verifyPowerOff(CREDS, { softTimeout: 20, hardTimeout: 20, pollInterval: 1 }));

    expect(err).toHaveProperty('message', 'Server did not power off after 64s (soft + hard)');
    expect(events.filter((e) => e.startsWith('powerStatus'))).toHaveLength(4);
  });
});

describe('PowerManagementService behaviour pins: boot device', () => {
  it('sets a persistent uefi pxe override by default', async () => {
    const { service, events } = harness({ retryResult: { result: 'success', extra: 1 } });

    expect(await service.setBootDevice(CREDS)).toEqual({
      device: 'pxe',
      uefi: true,
      persistent: true,
      result: 'success',
    });
    expect(events.slice(RESOLVE.length)).toEqual([
      "info Setting persistent boot device to 'pxe' job=job-7",
      'retry pxe job-7 {"maxRetries":3,"uefi":true,"persistent":true} cipher=3',
    ]);
  });

  it('sets a one-time override and stringifies a non-string device', async () => {
    const { service, events } = harness({ retryResult: { result: 'failure' } });

    expect(await service.setBootDevice(CREDS, 5, { persistent: false })).toEqual({
      device: 5,
      uefi: true,
      persistent: false,
      result: 'failure',
    });
    expect(events.slice(RESOLVE.length)).toEqual([
      "info Setting one-time boot device to '5' job=job-7",
      'retry 5 job-7 {"maxRetries":3,"uefi":true,"persistent":false} cipher=3',
    ]);
  });

  it('verifies the selector read from boot param 5', async () => {
    const { service, events } = harness({
      bootParam: ipmi(true, 'Boot parameter data: 8008\n Boot Device Selector : Force Boot from default Hard-Drive \n'),
    });

    expect(await service.verifyBootDevice(CREDS, 'disk')).toEqual({
      verified: true,
      device: 'Force Boot from default Hard-Drive',
    });
    expect(events.slice(RESOLVE.length)).toEqual([
      'getBootParam 5 cipher=3',
      'info Boot device verified: Force Boot from default Hard-Drive job=job-7',
    ]);
  });

  it('defaults the expected device to pxe', async () => {
    const { service } = harness();

    expect(await service.verifyBootDevice(CREDS)).toEqual({ verified: true, device: 'Force PXE' });
  });

  it.each([
    ['pxe', 'No override', "Boot device mismatch: expected 'Force PXE', got 'No override'"],
    ['floppy', 'Force PXE', "Boot device mismatch: expected 'null', got 'Force PXE'"],
    ['toString', 'Force PXE', "Boot device mismatch: expected 'null', got 'Force PXE'"],
  ])('warns and throws on a mismatch for %s', async (device, actual, message) => {
    const { service, events } = harness({ bootParam: ipmi(true, `Boot Device Selector : ${actual}`) });

    const err = await caught(service.verifyBootDevice(CREDS, device));

    expect(err).toBeInstanceOf(PowerManagementError);
    expect(err).toHaveProperty('message', message);
    expect(events[events.length - 1]).toBe(`warning ${message} job=job-7`);
  });

  it('reports unparsable output without throwing', async () => {
    const { service, events } = harness({ bootParam: ipmi(true, 'garbage') });

    expect(await service.verifyBootDevice(CREDS, 'cdrom')).toEqual({
      verified: false,
      reason: 'could not parse output',
      raw: 'garbage',
    });
    expect(events[events.length - 1]).toBe('warning Could not parse boot device from output: garbage job=job-7');
  });

  it('throws when the boot param read fails', async () => {
    const { service } = harness({ bootParam: ipmi(false, '', 'read failed') });

    const err = await caught(service.verifyBootDevice(CREDS, 'bios'));

    expect(err).toBeInstanceOf(PowerManagementError);
    expect(err).toHaveProperty('message', 'Failed to read boot param 5: read failed');
  });
});

describe('PowerManagementService behaviour pins: power on and status', () => {
  it('returns early when already on', async () => {
    const { service, events } = harness({ statuses: ['on'] });

    expect(await service.powerOn(CREDS)).toEqual({ power_state: 'on', already_on: true });
    expect(events.slice(RESOLVE.length)).toEqual(['powerStatus cipher=3', 'info Server already powered on job=job-7']);
  });

  it('stamps the power-on time before sending the command', async () => {
    const { service, events } = harness({ statuses: ['off'], retryAdvance: 7 });

    expect(await service.powerOn(CREDS)).toEqual({ power_state: 'on', powered_on_at_ms: WALL_START_MS });
    expect(events.slice(RESOLVE.length)).toEqual([
      'powerStatus cipher=3',
      'info Sending power on job=job-7',
      'retry on job-7 {"maxRetries":3} cipher=3',
    ]);
  });

  it('reports the chassis state', async () => {
    const { service, events } = harness({ statuses: ['off'] });

    expect(await service.powerStatus(CREDS)).toBe('off');
    expect(events).toEqual([...RESOLVE, 'powerStatus cipher=3']);
  });

  it('verifies power on by polling with the default interval', async () => {
    const { service, events } = harness({ statuses: ['off', 'on'] });

    expect(await service.verifyPowerOn(CREDS)).toEqual({
      verified: true,
      elapsed_seconds: 10,
      powered_on_at_ms: WALL_START_MS + 10_000,
    });
    expect(events.slice(RESOLVE.length)).toEqual([
      'info Verifying power on (timeout 60s) job=job-7',
      'powerStatus cipher=3',
      'sleep 10',
      'powerStatus cipher=3',
      'info Power on verified after 10s job=job-7',
    ]);
  });

  it('throws after the default power-on window', async () => {
    const { service, events } = harness({ statuses: ['off'] });

    const err = await caught(service.verifyPowerOn(CREDS));

    expect(err).toBeInstanceOf(PowerManagementError);
    expect(err).toHaveProperty('message', 'Server did not power on after 60s');
    expect(events.filter((e) => e.startsWith('sleep'))).toEqual(Array.from({ length: 6 }, () => 'sleep 10'));
  });

  it('measures the power-on window on the clock, not by poll count', async () => {
    const { service, events } = harness({ statuses: ['off'], statusAdvance: 25 });

    const err = await caught(service.verifyPowerOn(CREDS, { timeout: 60, pollInterval: 1 }));

    expect(err).toHaveProperty('message', 'Server did not power on after 78s');
    expect(events.filter((e) => e.startsWith('powerStatus'))).toHaveLength(3);
  });
});

describe('PowerManagementService behaviour pins: BMC reset', () => {
  it('issues a cold reset and accepts success', async () => {
    const { service, events } = harness();

    expect(await service.bmcResetCold(CREDS)).toEqual({ reset_type: 'cold', result: 'success' });
    expect(events.slice(RESOLVE.length)).toEqual([
      'info Issuing BMC cold reset (mc reset cold) job=job-7',
      'retry cold job-7 {"maxRetries":3} cipher=3',
      'info BMC cold reset command accepted job=job-7',
    ]);
  });

  const rejections: [Record<string, unknown>, string][] = [
    [{ result: 'failure', response: 'mc reset rejected' }, 'BMC cold reset failed: mc reset rejected'],
    [{ result: 'failure', response: 42 }, 'BMC cold reset failed: 42'],
    [{ result: 'failure', response: undefined }, 'BMC cold reset failed: unknown error'],
    [{ result: 'failure' }, 'BMC cold reset failed: unknown error'],
    [{}, 'BMC cold reset failed: unknown error'],
  ];

  it.each(rejections)('throws on a rejected cold reset %#', async (retryResult, message) => {
    const { service, events } = harness({ retryResult });

    const err = await caught(service.bmcResetCold(CREDS));

    expect(err).toBeInstanceOf(PowerManagementError);
    expect(err).toHaveProperty('message', message);
    expect(events.some((e) => e.includes('accepted'))).toBe(false);
  });

  it('waits, then polls ping until the BMC answers, without resolving a device', async () => {
    const { service, events } = harness({ pings: [false, true] });

    expect(await service.verifyBmcRecovery(bmcCredentials(' 10.0.0.9 ', 'x', 'y'))).toEqual({
      recovered: true,
      elapsed_seconds: 40,
    });
    expect(events).toEqual([
      'info Waiting 30s for BMC to begin reboot cycle job=job-7',
      'sleep 30',
      'info Polling BMC recovery on  10.0.0.9  (timeout 270s) job=job-7',
      'ping  10.0.0.9  job-7',
      'sleep 10',
      'ping  10.0.0.9  job-7',
      'info BMC recovered after 40s job=job-7',
    ]);
  });

  it('throws when the BMC does not recover in the window', async () => {
    const { service, events } = harness();

    const err = await caught(service.verifyBmcRecovery(CREDS, { initialDelay: 10, pollInterval: 10, timeout: 40 }));

    expect(err).toBeInstanceOf(PowerManagementError);
    expect(err).toHaveProperty('message', 'BMC did not recover within 40s after cold reset');
    expect(events.filter((e) => e.startsWith('ping'))).toHaveLength(3);
  });

  it('runs the default recovery window to its end', async () => {
    const { service, events } = harness();

    await caught(service.verifyBmcRecovery(CREDS));

    expect(events.filter((e) => e.startsWith('ping'))).toHaveLength(27);
    expect(events.filter((e) => e.startsWith('sleep'))).toEqual([
      'sleep 30',
      ...Array.from({ length: 27 }, () => 'sleep 10'),
    ]);
  });
});

describe('PowerManagementServiceFactory behaviour pins', () => {
  it('creates a service bound to the job id and shared deps', async () => {
    const { deps, events } = harness();

    const service = await new PowerManagementServiceFactory(deps).create('job-9');

    expect(service).toBeInstanceOf(PowerManagementService);
    await service.powerStatus(CREDS);
    expect(events[0]).toBe('pingWithRetry 10.0.0.9 job-9');
  });
});
