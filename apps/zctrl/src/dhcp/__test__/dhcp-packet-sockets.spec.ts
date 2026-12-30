// Proves PacketSocketSet opens AF_PACKET sockets only on served NICs, reopens a stale ifindex, disables once on addon loss.
// Packet sockets are InMemoryPacketSocket fakes; the ifindex resolver and logger are vi.fn stubs.
import { describe, expect, it, vi } from 'vitest';

import type { DhcpLogger } from '../dhcp-manager-types.js';
import { PacketSocketSet } from '../dhcp-packet-sockets.js';
import { buildFrame, ipToBuffer } from '../l2/frame.js';
import { InMemoryPacketSocket, type NativeSocketResult } from '../l2/packet-socket.js';
import { macToBytes } from '../protocol.js';
import { iface } from './test-factories.js';

const ETH0 = iface('eth0', '10.0.0.1');
const ETH1 = iface('eth1', '172.16.0.1');
const JOB = 'job-1';

function makeLogger() {
  return { info: vi.fn<DhcpLogger['info']>(), warn: vi.fn<DhcpLogger['warn']>(), error: vi.fn<DhcpLogger['error']>() };
}

function setup(
  plan: (ifname: string) => NativeSocketResult,
  liveIfindex: (ifname: string) => number | null = () => null,
) {
  const logger = makeLogger();
  const created: Array<{ ifname: string; socket: InMemoryPacketSocket }> = [];
  const onPayload = vi.fn();
  const createPacketSocket = vi.fn((ifname: string): NativeSocketResult => {
    const result = plan(ifname);
    if (result.kind === 'ok' && result.socket instanceof InMemoryPacketSocket) {
      created.push({ ifname, socket: result.socket });
    }
    return result;
  });
  const set = new PacketSocketSet(createPacketSocket, liveIfindex, logger, onPayload, () => true);
  return { set, logger, created, onPayload, createPacketSocket };
}

const ok = (ifindex: number) => (): NativeSocketResult => ({
  kind: 'ok',
  socket: new InMemoryPacketSocket(ifindex, Buffer.from([2, 0, 0, 0, 0, ifindex])),
});

describe('PacketSocketSet', () => {
  it('opens sockets only on served interfaces and reports coverage', () => {
    const { set, logger } = setup(ok(3));

    set.reconcile(new Set(['eth0']), [ETH0, ETH1], JOB);

    expect(set.size).toBe(1);
    expect(set.has('eth0')).toBe(true);
    expect(set.has('eth1')).toBe(false);
    expect(set.get('eth0')?.ifindex).toBe(3);
    expect(set.localMac('eth0')).toEqual(Buffer.from([2, 0, 0, 0, 0, 3]));
    expect(set.coversAll(new Set(['eth0']))).toBe(true);
    expect(set.coversAll(new Set(['eth0', 'eth1']))).toBe(false);
    expect(set.coversAll(new Set())).toBe(false);
    expect(logger.info).toHaveBeenCalledWith('AF_PACKET DHCP transport active on: eth0', { jobId: JOB });
  });

  it('reopens a socket whose interface came back under a new ifindex', () => {
    let live: number | null = 3;
    const { set, created } = setup(ok(3), () => live);
    set.reconcile(new Set(['eth0']), [ETH0], JOB);
    set.reconcile(new Set(['eth0']), [ETH0], JOB);
    expect(created).toHaveLength(1);
    const first = created[0]?.socket;
    const closeSpy = first === undefined ? null : vi.spyOn(first, 'close');

    live = 9;
    set.reconcile(new Set(['eth0']), [ETH0], JOB);

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(2);
    expect(set.size).toBe(1);
  });

  it('disables opening once when the addon is unavailable, logging once and never re-probing', () => {
    const { set, logger, createPacketSocket } = setup(() => ({ kind: 'addon-unavailable', reason: 'addon missing' }));

    set.reconcile(new Set(['eth0', 'eth1']), [ETH0, ETH1], JOB);
    set.reconcile(new Set(['eth0', 'eth1']), [ETH0, ETH1], JOB);

    expect(createPacketSocket).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith('AF_PACKET unavailable (addon missing); using dgram-only DHCP transport', {
      jobId: JOB,
    });
    expect(set.size).toBe(0);
  });

  it('retries a NIC error on the next reconcile and closes de-served sockets', () => {
    let fail = true;
    const { set, logger } = setup((ifname) =>
      fail && ifname === 'eth1' ? { kind: 'nic-error', nicError: 'ENODEV' } : ok(4)(),
    );

    set.reconcile(new Set(['eth0', 'eth1']), [ETH0, ETH1], JOB);
    expect(logger.warn).toHaveBeenCalledWith('AF_PACKET socket failed on eth1: ENODEV; will retry next reconcile', {
      jobId: JOB,
    });
    expect(set.has('eth1')).toBe(false);

    fail = false;
    set.reconcile(new Set(['eth0', 'eth1']), [ETH0, ETH1], JOB);
    expect(set.has('eth1')).toBe(true);

    set.reconcile(new Set(['eth1']), [ETH0, ETH1], JOB);
    expect(set.has('eth0')).toBe(false);
    expect(set.size).toBe(1);
  });

  it('forwards parsed frame payloads and logs a malformed frame', () => {
    const { set, created, onPayload, logger } = setup(ok(5));
    set.reconcile(new Set(['eth0']), [ETH0], JOB);
    const socket = created[0]?.socket;
    const payload = Buffer.from('dhcp-payload');
    const frame = buildFrame({
      srcMac: macToBytes('00:0b:82:01:fc:42'),
      dstMac: Buffer.alloc(6, 0xff),
      srcIp: ipToBuffer('10.0.0.77'),
      dstIp: ipToBuffer('255.255.255.255'),
      srcPort: 68,
      dstPort: 67,
      payload,
    });

    socket?.inject({ ifindex: 5, srcMac: Buffer.alloc(6), frame });
    socket?.inject({ ifindex: 5, srcMac: Buffer.alloc(6), frame: Buffer.alloc(4) });

    expect(onPayload).toHaveBeenCalledWith(5, 'eth0', payload, JOB, '10.0.0.77');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/^DHCP AF_PACKET malformed frame on eth0: /), {
      jobId: JOB,
    });
  });

  it('closes every socket on closeAll and refuses a MAC lookup afterwards', () => {
    const { set } = setup(ok(6));
    set.reconcile(new Set(['eth0', 'eth1']), [ETH0, ETH1], JOB);
    expect(set.size).toBe(2);

    set.closeAll();

    expect(set.size).toBe(0);
    expect(() => set.localMac('eth0')).toThrow('resolveLocalMac: no AF_PACKET socket for interface eth0');
  });
});
