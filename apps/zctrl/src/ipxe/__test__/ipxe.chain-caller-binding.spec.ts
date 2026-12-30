// Proves both chain routes check the caller against its DHCP lease before any write, through the real binding check.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResultsService } from '../../bullmq/results.service';
import { dhcpLease } from '../../common/redis/hub-wire-keys';
import type { ClientBindingDeps, ClientBindingMode } from '../../device-record/client-device-binding';
import { deviceRecordSchema, type DeviceRecord } from '../../device-record/device-record.schema';
import { ResolveOutcome, type ResolveResult } from '../../device-record/device-record.service';
import { logWarning } from '../../logger/logger.service';
import { createChainCallerBinding } from '../chain-caller-binding';
import type { ChainService } from '../chain.service';
import { IpxeController, type PendingDeviceFacts } from '../ipxe.controller';

vi.mock('../../logger/logger.service', () => ({
  logInfo: vi.fn(async () => {}),
  logError: vi.fn(async () => {}),
  logWarning: vi.fn(async () => {}),
  logDebug: vi.fn(async () => {}),
}));

const CALLER_IP = '192.168.200.10';
const MAC = '3c:ec:ef:00:00:01';
const OTHER_MAC = '3c:ec:ef:00:00:02';
const DEVICE = 'abcdef00-0000-0000-0000-000000000002';

function lease(mac: string): string {
  return JSON.stringify({
    ip: CALLER_IP,
    mac,
    hostname: null,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
}

function provisioningRecord(): DeviceRecord {
  return deviceRecordSchema.parse({
    id: DEVICE,
    is_placeholder: false,
    status: 'provisioning',
    last_job_id: 'plan-1',
  });
}

function realRecord(): DeviceRecord {
  return deviceRecordSchema.parse({ id: DEVICE, is_placeholder: false, status: 'inventory' });
}

function configuredRecord(): DeviceRecord {
  return deviceRecordSchema.parse({
    id: DEVICE,
    is_placeholder: false,
    status: 'inventory',
    netplan: 'network:\n  ethernets:\n    eno1:\n      addresses:\n        - 10.1.1.5/24\n',
  });
}

function installedRecord(): DeviceRecord {
  return deviceRecordSchema.parse({ id: DEVICE, is_placeholder: false, status: 'provisioned', installed_os: 'ubuntu' });
}

interface SetupOptions {
  leaseMac?: string;
  mode?: ClientBindingMode;
  ownAddress?: boolean;
  /** What resolveRecord returns, and by default what a pointer lookup finds. */
  record?: ResolveResult;
  /** What a lookup of the MAC alone finds, when it differs from the record. */
  macRecord?: ResolveResult;
  /** The device the pointer of the lease MAC resolves to. */
  leaseDeviceId?: string;
  netplanIp?: string;
}

function setup(options: SetupOptions) {
  const deps: ClientBindingDeps = {
    getRaw: vi.fn(async (key) => (options.leaseMac && key === dhcpLease(CALLER_IP) ? lease(options.leaseMac) : null)),
    resolveDeviceIdByMac: vi.fn(async (mac: string) => {
      if (mac === options.leaseMac) return options.leaseDeviceId ?? null;
      const owner = options.macRecord ?? options.record ?? ResolveOutcome.UNKNOWN;
      return typeof owner === 'string' ? null : owner.id;
    }),
    getNetplan: vi.fn(async () =>
      options.netplanIp ? `network:\n  ethernets:\n    eno1:\n      addresses:\n        - ${options.netplanIp}/24\n` : null,
    ),
    ...(options.ownAddress ? { isOwnAddress: (ip: string) => ip === CALLER_IP } : {}),
  };
  const record = options.record ?? ResolveOutcome.UNKNOWN;
  const chain = {
    resolveRecord: vi.fn(async (..._args: unknown[]) => record),
    resolveByPointerOnly: vi.fn(async (identifiers: Readonly<Record<string, string>>) =>
      Object.keys(identifiers).length === 1 && identifiers.mac && options.macRecord ? options.macRecord : record,
    ),
    renderForRecord: vi.fn(async (..._args: unknown[]) => '#!ipxe\nboot'),
    renderDiskBootOnly: vi.fn(async (known: ResolveResult) =>
      typeof known !== 'string' && known.installed_os ? '#!ipxe\ndisk' : null,
    ),
    validateRequest: vi.fn(),
  };
  const registerPending = vi.fn(async (_jobId: string, _facts: PendingDeviceFacts) => true);
  const recordChainHit = vi.fn(async () => {});
  const recordGiveup = vi.fn(async () => {});
  const results = { enqueueResult: vi.fn(async () => true) };
  const controller = new IpxeController(
    chain as unknown as ChainService,
    createChainCallerBinding(deps, chain.resolveByPointerOnly, () => options.mode ?? 'enforce'),
    registerPending,
    results as unknown as ResultsService,
    recordChainHit,
    recordGiveup,
  );
  return { controller, chain, registerPending, recordChainHit, recordGiveup, results };
}

function replyRecorder(): { reply: any; recorded: { status: number | null; body: unknown } } {
  const recorded: { status: number | null; body: unknown } = { status: null, body: null };
  const reply: any = {
    status(code: number) {
      recorded.status = code;
      return reply;
    },
    header() {
      return reply;
    },
    send(payload: unknown) {
      recorded.body = payload;
      return reply;
    },
  };
  return { reply, recorded };
}

function request(ip = CALLER_IP): any {
  return { headers: {}, ip, query: {}, body: {} };
}

const CHAIN_BODY = { platform: 'efi', buildarch: 'x86_64', mac: MAC, serial: 'ABC-123', ip: '10.9.9.9' };

describe('POST /api/chain caller binding', () => {
  beforeEach(() => {
    vi.mocked(logWarning).mockClear();
  });

  it('refuses an unbound caller in enforce and writes nothing', async () => {
    const t = setup({ mode: 'enforce' });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint(CHAIN_BODY, request(), reply);

    expect(recorded.status).toBe(403);
    expect(t.chain.resolveRecord).not.toHaveBeenCalled();
    expect(t.chain.renderForRecord).not.toHaveBeenCalled();
    expect(t.registerPending).not.toHaveBeenCalled();
    expect(t.recordChainHit).not.toHaveBeenCalled();
  });

  it('refuses a caller whose address is leased to a different MAC', async () => {
    const t = setup({ leaseMac: OTHER_MAC });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint(CHAIN_BODY, request(), reply);

    expect(recorded.status).toBe(403);
    expect(t.registerPending).not.toHaveBeenCalled();
    expect(t.recordChainHit).not.toHaveBeenCalled();
  });

  it('refuses the address of the zone controller even with a lease for the MAC', async () => {
    const t = setup({ leaseMac: MAC, ownAddress: true });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint(CHAIN_BODY, request(), reply);

    expect(recorded.status).toBe(403);
    expect(t.chain.resolveRecord).not.toHaveBeenCalled();
  });

  it('serves a caller that holds the lease and stores the caller address, not the one in the body', async () => {
    const t = setup({ leaseMac: MAC });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint(CHAIN_BODY, request(), reply);

    expect(recorded.status).toBe(200);
    expect(t.registerPending).toHaveBeenCalledTimes(1);
    expect(t.registerPending.mock.calls[0]?.[1].ip).toBe(CALLER_IP);
    expect(t.chain.resolveRecord.mock.calls[0]?.[0]).toMatchObject({ mac: MAC, ip: CALLER_IP });
    expect(t.recordChainHit).toHaveBeenCalled();
  });

  it('lets only a bound caller start an inventory run', async () => {
    const t = setup({ leaseMac: MAC });
    const { reply } = replyRecorder();

    await t.controller.chainEndpoint(CHAIN_BODY, request(), reply);

    const inventoryAllowed = t.chain.renderForRecord.mock.calls[0]?.[6];
    expect(inventoryAllowed).toBe(true);
  });

  it('serves an unbound caller in observe as before and logs WOULD REFUSE', async () => {
    const t = setup({ mode: 'observe' });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint(CHAIN_BODY, request(), reply);

    expect(recorded.status).toBe(200);
    expect(t.chain.resolveRecord).toHaveBeenCalledTimes(1);
    expect(t.registerPending.mock.calls[0]?.[1].ip).toBe(CALLER_IP);
    expect(vi.mocked(logWarning)).toHaveBeenCalledWith(
      expect.stringContaining('device-binding WOULD REFUSE route=chain '),
      expect.anything(),
    );
  });
});

describe('POST /api/chain binding to the resolved device', () => {
  const VICTIM_BODY = { ...CHAIN_BODY, serial: 'VICTIM-1' };

  it('refuses a lease holder whose MAC has no device when the serial names a configured device', async () => {
    const t = setup({ leaseMac: MAC, record: configuredRecord() });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint(VICTIM_BODY, request(), reply);

    expect(recorded.status).toBe(403);
    expect(t.chain.renderForRecord).not.toHaveBeenCalled();
    expect(t.registerPending).not.toHaveBeenCalled();
    expect(t.recordChainHit).not.toHaveBeenCalled();
  });

  it('serves the first boot of a device registered by its BMC only, from a lease on a new NIC MAC', async () => {
    const t = setup({ leaseMac: MAC, record: realRecord() });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint({ ...VICTIM_BODY, ipmi_mac: '3c:ec:ef:00:00:10' }, request(), reply);

    expect(recorded.status).toBe(200);
    expect(t.chain.renderForRecord).toHaveBeenCalledTimes(1);
    expect(t.recordChainHit).toHaveBeenCalled();
  });

  it('refuses the same caller when the address holds no lease', async () => {
    const t = setup({ record: realRecord() });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint({ ...VICTIM_BODY, ipmi_mac: '3c:ec:ef:00:00:10' }, request(), reply);

    expect(recorded.status).toBe(403);
    expect(t.chain.renderForRecord).not.toHaveBeenCalled();
  });

  it('logs one WOULD REFUSE line in observe for an unbound boot of a real device', async () => {
    const t = setup({ mode: 'observe', record: configuredRecord() });
    const { reply } = replyRecorder();
    vi.mocked(logWarning).mockClear();

    await t.controller.chainEndpoint(VICTIM_BODY, request(), reply);

    const lines = vi.mocked(logWarning).mock.calls.filter(([message]) => message.includes('WOULD REFUSE'));
    expect(lines).toHaveLength(1);
  });

  it('serves a lease holder whose MAC points at the device that is rendered', async () => {
    const t = setup({ leaseMac: MAC, record: realRecord(), leaseDeviceId: DEVICE });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint(CHAIN_BODY, request(), reply);

    expect(recorded.status).toBe(200);
    expect(t.chain.renderForRecord.mock.calls[0]?.[6]).toBe(true);
    expect(t.recordChainHit).toHaveBeenCalled();
  });

  it('gives an unbound caller the disk boot script of an installed device and writes nothing', async () => {
    const t = setup({ leaseMac: MAC, record: installedRecord() });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint(VICTIM_BODY, request(), reply);

    expect(recorded.status).toBe(200);
    expect(recorded.body).toBe('#!ipxe\ndisk');
    expect(t.chain.renderForRecord).not.toHaveBeenCalled();
    expect(t.registerPending).not.toHaveBeenCalled();
    expect(t.recordChainHit).not.toHaveBeenCalled();
  });

  it('gives an installed device with no lease and no netplan match only the disk boot script', async () => {
    const t = setup({ record: installedRecord() });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint(CHAIN_BODY, request(), reply);

    expect(recorded.status).toBe(200);
    expect(recorded.body).toBe('#!ipxe\ndisk');
    expect(t.chain.resolveRecord).not.toHaveBeenCalled();
    expect(t.recordChainHit).not.toHaveBeenCalled();
  });

  it('refuses an address leased to another MAC even when the serial names the device that holds the address', async () => {
    const t = setup({ leaseMac: OTHER_MAC, record: realRecord(), leaseDeviceId: DEVICE, netplanIp: CALLER_IP });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint(CHAIN_BODY, request(), reply);

    expect(recorded.status).toBe(403);
    expect(t.recordChainHit).not.toHaveBeenCalled();
    expect(t.registerPending).not.toHaveBeenCalled();
  });

  it('refuses a netplan holder that names a MAC the device does not own', async () => {
    const t = setup({ record: realRecord(), macRecord: ResolveOutcome.UNKNOWN, netplanIp: CALLER_IP });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint(CHAIN_BODY, request(), reply);

    expect(recorded.status).toBe(403);
    expect(t.recordChainHit).not.toHaveBeenCalled();
  });

  it('serves a netplan holder that names a MAC of its own device', async () => {
    const t = setup({ record: realRecord(), macRecord: realRecord(), netplanIp: CALLER_IP });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint(CHAIN_BODY, request(), reply);

    expect(recorded.status).toBe(200);
    expect(t.recordChainHit).toHaveBeenCalled();
  });

  it('checks the lease against a locally-administered MAC that the identity rules drop', async () => {
    const laaMac = '52:54:00:00:00:09';
    const t = setup({ leaseMac: laaMac });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainEndpoint({ ...CHAIN_BODY, mac: laaMac }, request(), reply);

    expect(recorded.status).toBe(200);
    expect(t.registerPending.mock.calls[0]?.[1].mac).toBe('');
    expect(t.chain.resolveRecord.mock.calls[0]?.[0]).not.toHaveProperty('mac');
  });
});

describe('GET /api/chain-unreachable caller binding', () => {
  const query = { mac: MAC, attempts: '8' };

  it('answers an unbound caller 200 and writes no marker and no failed step', async () => {
    const t = setup({ record: provisioningRecord() });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainUnreachable(query, request(), reply);

    expect(recorded.status).toBe(200);
    expect(recorded.body).toBe('ok');
    expect(t.recordGiveup).not.toHaveBeenCalled();
    expect(t.results.enqueueResult).not.toHaveBeenCalled();
  });

  it('records the marker and the failed step for the lease holder of that MAC', async () => {
    const t = setup({ leaseMac: MAC, record: provisioningRecord() });
    const { reply, recorded } = replyRecorder();

    await t.controller.chainUnreachable(query, request(), reply);

    expect(recorded.status).toBe(200);
    expect(t.recordGiveup).toHaveBeenCalledTimes(1);
    expect(t.results.enqueueResult).toHaveBeenCalledWith(
      expect.objectContaining({ planId: 'plan-1', stepName: 'ipxe_chainload', status: 'failed' }),
    );
  });

  it('writes nothing for an address leased to another MAC', async () => {
    const t = setup({ leaseMac: OTHER_MAC, record: provisioningRecord() });
    const { reply } = replyRecorder();

    await t.controller.chainUnreachable(query, request(), reply);

    expect(t.recordGiveup).not.toHaveBeenCalled();
    expect(t.results.enqueueResult).not.toHaveBeenCalled();
  });

  it('still writes in observe and logs WOULD REFUSE', async () => {
    const t = setup({ mode: 'observe', record: provisioningRecord() });
    const { reply } = replyRecorder();

    await t.controller.chainUnreachable(query, request(), reply);

    expect(t.recordGiveup).toHaveBeenCalledTimes(1);
    expect(t.results.enqueueResult).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logWarning)).toHaveBeenCalledWith(
      expect.stringContaining('device-binding WOULD REFUSE route=chain-unreachable'),
      expect.anything(),
    );
  });
});
