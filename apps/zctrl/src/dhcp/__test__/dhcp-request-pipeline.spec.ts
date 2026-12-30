// Proves DhcpRequestPipeline counts a standby drop before the coverage drop and the dedup, then dedups by identity.
// The engine, packet-socket view and clock are stubs; countDroppedStandby is spied through a partial module mock.
import * as dgram from 'node:dgram';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DhcpLogger } from '../dhcp-manager-types.js';
import type { PacketSocketView } from '../dhcp-packet-sockets.js';
import { DhcpRequestPipeline } from '../dhcp-request-pipeline.js';
import { type DhcpEngine, countDroppedStandby } from '../dhcp-server.js';
import { ipToBuffer } from '../l2/frame.js';
import { MAGIC_COOKIE, OPTIONS_OFFSET, macToBytes } from '../protocol.js';

vi.mock('../dhcp-server.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../dhcp-server.js')>();
  return { ...actual, countDroppedStandby: vi.fn() };
});

const JOB = 'job-1';
const DISCOVER = 1;

function wire(type: number, xid = 0x1234, ciaddr = '0.0.0.0', giaddr = '0.0.0.0'): Buffer {
  const head = Buffer.alloc(OPTIONS_OFFSET);
  head[0] = 1;
  head[1] = 1;
  head[2] = 6;
  head.writeUInt32BE(xid, 4);
  ipToBuffer(ciaddr).copy(head, 12);
  ipToBuffer(giaddr).copy(head, 24);
  macToBytes('00:0b:82:01:fc:42').copy(head, 28);
  head.writeUInt32BE(MAGIC_COOKIE, 236);
  return Buffer.concat([head, Buffer.from([53, 1, type, 255])]);
}

function setup(options: { leader?: boolean; hydrated?: boolean; packetSockets?: string[]; served?: string[]; accept?: (address: string) => boolean } = {}) {
  const state = { leader: options.leader ?? true, hydrated: options.hydrated ?? true, nowMs: 1000 };
  const names = new Set(options.packetSockets ?? []);
  const packetSockets: PacketSocketView = {
    get size() {
      return names.size;
    },
    has: (ifname) => names.has(ifname),
    get: () => undefined,
    coversAll: (served) => names.size > 0 && served.size > 0 && [...served].every((n) => names.has(n)),
    localMac: () => Buffer.alloc(6),
  };
  const handle = vi.fn<DhcpEngine['handle']>(() => null);
  const screenSource = vi.fn<DhcpEngine['screenSource']>(() => null);
  const logger: DhcpLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const pipeline = new DhcpRequestPipeline({
    logger,
    packetSockets,
    engine: () => ({ handle, screenSource }),
    isLeader: () => state.leader,
    hydrated: () => state.hydrated,
    serverId: () => '10.0.0.1',
    servedNames: () => new Set(options.served ?? []),
    nowMs: () => state.nowMs,
    acceptSource: options.accept ?? (() => true),
    listenSocket: () => null,
    replySockets: () => null,
  });
  return { pipeline, handle, screenSource, logger, state };
}

const rinfo = (address: string): dgram.RemoteInfo => ({ address, port: 68, family: 'IPv4', size: 300 });
const udp = dgram.createSocket('udp4');

describe('DhcpRequestPipeline', () => {
  beforeEach(() => {
    vi.mocked(countDroppedStandby).mockClear();
  });

  afterAll(() => {
    udp.close();
  });

  it('counts every standby copy, including duplicates and full-coverage dgram copies, without reaching the engine', () => {
    const { pipeline, handle } = setup({ leader: false, packetSockets: ['eth0'], served: ['eth0'] });

    pipeline.handleAfpacketFrame(2, 'eth0', wire(DISCOVER), JOB, '0.0.0.0');
    pipeline.handleAfpacketFrame(2, 'eth0', wire(DISCOVER), JOB, '0.0.0.0');
    pipeline.handleMessage(udp, wire(DISCOVER), rinfo('10.0.0.50'), JOB, false);

    expect(countDroppedStandby).toHaveBeenCalledTimes(3);
    expect(handle).not.toHaveBeenCalled();
  });

  it('counts a standby drop for a non-hydrated leader', () => {
    const { pipeline, handle } = setup({ hydrated: false });

    pipeline.handleAfpacketFrame(2, 'eth0', wire(DISCOVER), JOB, '0.0.0.0');

    expect(countDroppedStandby).toHaveBeenCalledTimes(1);
    expect(handle).not.toHaveBeenCalled();
  });

  it('dedups a request seen on both paths inside the window and admits it again after the window', () => {
    const { pipeline, handle, state } = setup({ packetSockets: ['eth0'], served: ['eth0', 'eth1'] });

    pipeline.handleAfpacketFrame(2, 'eth0', wire(DISCOVER), JOB, '0.0.0.0');
    pipeline.handleAfpacketFrame(2, 'eth0', wire(DISCOVER), JOB, '0.0.0.0');
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith(
      expect.objectContaining({ xid: 0x1234 }),
      '10.0.0.1',
      false,
      { ifindex: 2, ifname: 'eth0' },
      '0.0.0.0',
    );

    state.nowMs += 500;
    pipeline.handleAfpacketFrame(2, 'eth0', wire(DISCOVER), JOB, '0.0.0.0');
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it('drops dgram copies under full coverage but keeps them under partial coverage', () => {
    const full = setup({ packetSockets: ['eth0'], served: ['eth0'] });
    full.pipeline.handleMessage(udp, wire(DISCOVER), rinfo('0.0.0.0'), JOB, false);
    full.pipeline.handleMessage(udp, wire(DISCOVER, 0x99), rinfo('10.0.0.50'), JOB, false);
    expect(full.handle).not.toHaveBeenCalled();

    const partial = setup({ packetSockets: ['eth0'], served: ['eth0', 'eth1'] });
    partial.pipeline.handleMessage(udp, wire(DISCOVER), rinfo('0.0.0.0'), JOB, false);
    expect(partial.handle).toHaveBeenCalledWith(expect.objectContaining({ xid: 0x1234 }), '10.0.0.1', false, null, '0.0.0.0');
  });

  it('hands the engine the IP source of a dgram packet and of an AF_PACKET frame', () => {
    const { pipeline, handle } = setup();

    pipeline.handleMessage(udp, wire(DISCOVER, 0x10), rinfo('10.0.0.50'), JOB, false);
    pipeline.handleAfpacketFrame(2, 'eth0', wire(DISCOVER, 0x11), JOB, '10.0.0.60');

    expect(handle).toHaveBeenNthCalledWith(1, expect.objectContaining({ xid: 0x10 }), '10.0.0.1', false, null, '10.0.0.50');
    expect(handle).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ xid: 0x11 }),
      '10.0.0.1',
      false,
      { ifindex: 2, ifname: 'eth0' },
      '10.0.0.60',
    );
  });

  it('logs malformed dgram and AF_PACKET payloads', () => {
    const { pipeline, logger, handle } = setup();

    pipeline.handleMessage(udp, Buffer.alloc(10), rinfo('10.0.0.50'), JOB, false);
    pipeline.handleAfpacketFrame(2, 'eth0', Buffer.alloc(10), JOB, '0.0.0.0');

    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/^DHCP malformed packet from 10\.0\.0\.50: /), {
      jobId: JOB,
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/^DHCP malformed AF_PACKET frame on eth0: /), {
      jobId: JOB,
    });
    expect(handle).not.toHaveBeenCalled();
  });

  describe('unicast and relayed requests on :67', () => {
    const device = (address: string): boolean => address.startsWith('10.');

    it('drops a unicast request whose source and giaddr are both refused', () => {
      const { pipeline, handle, logger } = setup({ accept: device });

      pipeline.handleMessage(udp, wire(DISCOVER, 0x1, '203.0.113.7'), rinfo('203.0.113.7'), JOB, false);
      pipeline.handleMessage(udp, wire(DISCOVER, 0x2, '0.0.0.0', '203.0.113.7'), rinfo('203.0.113.7'), JOB, false);

      expect(handle).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith('DHCP dropping request from non-device-network source 203.0.113.7', {
        jobId: JOB,
      });
    });

    it('admits a unicast request from an accepted source', () => {
      const { pipeline, handle } = setup({ accept: device });

      pipeline.handleMessage(udp, wire(DISCOVER, 0x3, '10.0.0.5'), rinfo('10.0.0.5'), JOB, false);

      expect(handle).toHaveBeenCalledTimes(1);
    });

    it('drops a request from a refused source whatever its giaddr names', () => {
      const { pipeline, handle } = setup({ accept: device });

      pipeline.handleMessage(udp, wire(DISCOVER, 0x4, '0.0.0.0', '10.0.0.1'), rinfo('203.0.113.7'), JOB, false);

      expect(handle).not.toHaveBeenCalled();
    });

    it('admits a relayed request from an accepted relay source', () => {
      const { pipeline, handle } = setup({ accept: device });

      pipeline.handleMessage(udp, wire(DISCOVER, 0x6, '0.0.0.0', '10.0.0.1'), rinfo('10.0.0.1'), JOB, false);

      expect(handle).toHaveBeenCalledTimes(1);
    });

    it('logs one drop per source within the latch window', () => {
      const { pipeline, logger } = setup({ accept: device });

      pipeline.handleMessage(udp, wire(DISCOVER, 0x7), rinfo('203.0.113.7'), JOB, false);
      pipeline.handleMessage(udp, wire(DISCOVER, 0x8), rinfo('203.0.113.7'), JOB, false);

      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it('admits a broadcast request from the wildcard source', () => {
      const { pipeline, handle } = setup({ accept: device });

      pipeline.handleMessage(udp, wire(DISCOVER, 0x5), rinfo('0.0.0.0'), JOB, false);

      expect(handle).toHaveBeenCalledTimes(1);
    });
  });
});
