// Covers the undefined/null branches added for strict mode: option reads past the buffer when the
// end bound exceeds it, and a request with no message type reaching DhcpEngine.handle.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { RecordingMeterFake } from '../../__test__/telemetry-meter-fake.js';
import { DHCPDISCOVER, DhcpParseError, OPT_HOSTNAME, parseOptions } from '../dhcp-options.js';
import { DhcpEngine } from '../dhcp-server.js';
import { InMemoryLeaseStore } from '../lease-store/in-memory-lease-store.js';
import { request } from './test-factories.js';

const holder = vi.hoisted((): { fake: RecordingMeterFake | null } => ({ fake: null }));

vi.mock('@repo/telemetry', async () => {
  const { createRecordingMeterFake } = await import('../../__test__/telemetry-meter-fake.js');
  const fake = createRecordingMeterFake();
  holder.fake = fake;
  return {
    getTelemetryMeter: () => fake.meter,
    emitTelemetryLog: vi.fn(),
    getBullMqTelemetry: () => undefined,
    isTelemetryEnabled: () => false,
    enrichActiveSpan: vi.fn(),
  };
});

let telemetryFake: RecordingMeterFake;
beforeEach(() => {
  const fake = holder.fake;
  if (fake === null) throw new Error('@repo/telemetry mock did not install the meter fake');
  telemetryFake = fake;
  telemetryFake.reset();
});

describe('parseOptions with an end bound past the buffer', () => {
  it('rejects a length byte that lies past the buffer', () => {
    const buf = Buffer.from([OPT_HOSTNAME]);
    expect(() => parseOptions(buf, 0, 3)).toThrow(DhcpParseError);
    expect(() => parseOptions(buf, 0, 3)).toThrow('truncated option header for code 12 at offset 0');
  });

  it('rejects a code byte that lies past the buffer', () => {
    const buf = Buffer.from([0]);
    expect(() => parseOptions(buf, 0, 2)).toThrow(DhcpParseError);
    expect(() => parseOptions(buf, 0, 2)).toThrow('truncated option header at offset 1');
  });

  it('still parses an in-bounds option when the bound equals the buffer length', () => {
    const buf = Buffer.from([OPT_HOSTNAME, 1, 0x68]);
    expect(parseOptions(buf, 0, buf.length).get(OPT_HOSTNAME)).toEqual(Buffer.from([0x68]));
  });
});

describe('DhcpEngine.handle with no message type', () => {
  it('drops the request without counting a message', () => {
    const engine = DhcpEngine.fromSubnets(
      {
        mode: 'AUTHORITATIVE',
        networks: [
          {
            interfaceKey: 'eth0',
            subnets: [
              {
                subnetMask: '255.255.255.0',
                rangeStart: '10.0.1.100',
                rangeEnd: '10.0.1.200',
                reservations: [],
                excludeIps: [],
                routers: [],
                dnsServers: [],
                leaseTtlSeconds: 3600,
                declineBackoffSeconds: 600,
                tftpServer: '',
                bootfile: '',
                bootfileByArch: new Map(),
                bootBootfile: '',
                bootServerName: '',
                bootServerAddress: '',
                dhcpOptions: [],
                dnsSelf: false,
                serverId: '10.0.1.1',
              },
            ],
          },
        ],
      },
      () => 1000,
      new InMemoryLeaseStore(),
      { warn: vi.fn(), error: vi.fn() },
    );

    const reply = engine.handle({ ...request(DHCPDISCOVER), messageType: null }, '10.0.1.1', false, {
      ifindex: 1,
      ifname: 'eth0',
    });

    expect(reply).toBeNull();
    expect(telemetryFake.counters['brokkr.dhcp.messages'] ?? []).toEqual([]);
  });
});
