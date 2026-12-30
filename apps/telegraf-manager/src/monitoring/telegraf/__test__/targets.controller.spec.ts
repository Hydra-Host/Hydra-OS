import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logWarning } from '../../../logger';
import { TargetRegistry } from '../target-registry';
import { TargetsController } from '../targets.controller';
import { TelegrafConfigCheck } from '../telegraf-config-check';

vi.mock('../../../logger', () => ({ logInfo: vi.fn(), logWarning: vi.fn() }));

const registry = { replaceAll: vi.fn(), upsert: vi.fn(), remove: vi.fn(), setZoneConfig: vi.fn() };
const configCheck = { check: vi.fn<(toml: string) => Promise<string | null>>() };
let controller: TargetsController;

beforeEach(async () => {
  vi.mocked(logWarning).mockClear();
  registry.replaceAll.mockReset();
  registry.upsert.mockReset();
  registry.remove.mockReset();
  registry.setZoneConfig.mockReset().mockReturnValue(true);
  configCheck.check.mockReset().mockResolvedValue(null);
  const moduleRef = await Test.createTestingModule({
    controllers: [TargetsController],
    providers: [
      { provide: TargetRegistry, useValue: registry },
      { provide: TelegrafConfigCheck, useValue: configCheck },
    ],
  }).compile();
  controller = moduleRef.get(TargetsController);
});

describe('TargetsController', () => {
  it('replaces the registry with the pushed snapshot, preserving every field', async () => {
    await controller.snapshot({
      devices: [
        {
          device_id: 'a',
          kind: 'server',
          pdu_profile: null,
          bmc_ip: '10.0.0.1',
          address_families: ['ipmi'],
          icmp_addresses: { ipmi: '10.0.0.2' },
          monitoring_tier: 'full',
        },
      ],
    });

    expect(registry.replaceAll).toHaveBeenCalledWith([
      {
        device_id: 'a',
        kind: 'server',
        pdu_profile: null,
        bmc_ip: '10.0.0.1',
        address_families: ['ipmi'],
        icmp_addresses: { ipmi: '10.0.0.2' },
        monitoring_tier: 'full',
      },
    ]);
  });

  it('rejects an invalid snapshot body', async () => {
    await expect(controller.snapshot({})).rejects.toThrow();
    expect(registry.replaceAll).not.toHaveBeenCalled();
  });

  it('applies the zone config without an addendum telegraf refuses, and still replaces the targets', async () => {
    configCheck.check.mockResolvedValue('plugin inputs.ping: fields ["urlz"] were not used');

    await controller.snapshot({
      devices: [],
      zone_config: {
        intervalsSeconds: {
          icmp: null,
          chassis_status: null,
          sensors: null,
          health: null,
          inventory: null,
          pdu_snmp: null,
          cdu: null,
        },
        scrapeTimeoutSeconds: null,
        snmpTimeoutSeconds: null,
        pingCount: null,
        addendum: '[[inputs.ping]]\nurls = ["10.9.9.9"]\n',
        pausedDeviceIds: [],
      },
    });

    expect(configCheck.check).toHaveBeenCalledWith(expect.stringContaining('origin = "addendum"'));
    expect(registry.setZoneConfig).toHaveBeenCalledWith(expect.objectContaining({ addendum: null }));
    expect(registry.replaceAll).toHaveBeenCalledWith([]);
  });

  it('upserts with the path device id and mapped descriptor', () => {
    controller.upsert('dev-1', { kind: 'pdu', pdu_profile: 'eaton' });

    expect(registry.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ device_id: 'dev-1', kind: 'pdu', pdu_profile: 'eaton' }),
    );
  });

  it('rejects an invalid upsert body', () => {
    expect(() => controller.upsert('dev-1', { monitoring_tier: 'nonsense' })).toThrow();
    expect(registry.upsert).not.toHaveBeenCalled();
  });

  it.each([
    ['an address that is not an IP literal', { bmc_ip: 'bmc.example.com' }],
    ['an ICMP address that is not an IP literal', { icmp_addresses: { ipmi: 'host.example.com' } }],
    ['an address with a zone index', { bmc_ip: 'fe80::1%eth0' }],
    ['an unknown address family', { address_families: ['ipv4'] }],
    ['an unknown ICMP address key', { icmp_addresses: { ipv4: '10.0.0.2' } }],
    ['a profile that is not a slug', { pdu_profile: "apc'; x" }],
    ['a hostname that telegraf would expand', { internal_name: 'a@{store:secret}' }],
    ['a community that telegraf would expand', { snmp_community: 'a@{store:secret}' }],
    [
      'an SNMP user that telegraf would expand',
      { snmp_v3: { user: 'a@{store:secret}', auth_protocol: 'SHA', priv_protocol: null } },
    ],
  ])('answers 400 to an upsert with %s', (_label, body) => {
    expect(() => controller.upsert('dev-1', { kind: 'pdu', ...body })).toThrow(BadRequestException);
    expect(registry.upsert).not.toHaveBeenCalled();
  });

  it.each(['has space', 'a"b', "a'b", 'a\nb', 'a]b', 'x'.repeat(129)])(
    'answers 400 to an upsert whose device id is %j',
    (deviceId) => {
      expect(() => controller.upsert(deviceId, { kind: 'server' })).toThrow(BadRequestException);
      expect(registry.upsert).not.toHaveBeenCalled();
    },
  );

  it('answers 400 to an upsert whose body is not an object', () => {
    expect(() => controller.upsert('dev-1', null)).toThrow(BadRequestException);
    expect(() => controller.upsert('dev-1', 'text')).toThrow(BadRequestException);
  });

  it('keeps the valid devices of a snapshot and drops the invalid ones', async () => {
    await controller.snapshot({
      devices: [
        { device_id: 'good-1', kind: 'server', bmc_ip: '10.0.0.1', icmp_addresses: { ipmi: '10.0.0.1' } },
        { device_id: 'bad-addr', kind: 'server', bmc_ip: 'not-an-address' },
        { device_id: 'bad id', kind: 'server' },
        { device_id: 'good-2', kind: 'server', bmc_ip: '2001:db8::2' },
      ],
    });

    expect(registry.replaceAll).toHaveBeenCalledTimes(1);
    expect(registry.replaceAll.mock.calls[0]?.[0].map((d: { device_id: string }) => d.device_id)).toEqual([
      'good-1',
      'good-2',
    ]);
  });

  it('names each dropped snapshot device by id and logs none of its field values', async () => {
    await controller.snapshot({
      devices: [{ device_id: 'bad-addr', kind: 'server', bmc_ip: 'not-an-address', snmp_community: 'a$b' }],
    });

    const messages = vi.mocked(logWarning).mock.calls.map(([message]) => message);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('"bad-addr"');
    expect(messages[0]).not.toContain('not-an-address');
    expect(messages[0]).not.toContain('a$b');
  });

  it('escapes control characters of a dropped device id so a log line cannot be split', async () => {
    await controller.snapshot({ devices: [{ device_id: 'a\nb', kind: 'server' }] });

    const message = vi.mocked(logWarning).mock.calls[0]?.[0] ?? '';
    expect(message).toContain('"a\\nb"');
    expect(message).not.toContain('\n');
  });

  it('escapes control characters of an invalid map key so a log line cannot be split', async () => {
    await controller.snapshot({
      devices: [
        { device_id: 'd1', kind: 'server', icmp_addresses: { 'x\n[telegraf-manager] forged line': '10.0.0.1' } },
      ],
    });

    const message = vi.mocked(logWarning).mock.calls[0]?.[0] ?? '';
    expect(message).toContain('x\\n[telegraf-manager] forged line');
    expect(message).not.toContain('\n');
  });

  it('drops a snapshot device whose free-text fields carry expansion markers and keeps the rest', async () => {
    await controller.snapshot({
      devices: [
        { device_id: 'good', kind: 'pdu', bmc_ip: '10.0.0.1', internal_name: 'PDU-A', snmp_community: 'public' },
        { device_id: 'bad-name', kind: 'server', bmc_ip: '10.0.0.2', internal_name: 'a@{store:secret}' },
        { device_id: 'bad-community', kind: 'pdu', bmc_ip: '10.0.0.3', snmp_community: 'a@{b:c}' },
      ],
    });

    expect(registry.replaceAll.mock.calls[0]?.[0].map((d: { device_id: string }) => d.device_id)).toEqual(['good']);
  });

  it('answers a rejected upsert with an error object that names the field', () => {
    let thrown: unknown;
    try {
      controller.upsert('dev-1', { kind: 'pdu', internal_name: 'a@{x}' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BadRequestException);
    expect(thrown instanceof BadRequestException && thrown.getResponse()).toEqual({
      error: expect.stringContaining('internal_name'),
    });
  });

  it('answers 400 to a snapshot whose device list is missing', async () => {
    await expect(controller.snapshot({ devices: 'x' })).rejects.toBeInstanceOf(BadRequestException);
    expect(registry.replaceAll).not.toHaveBeenCalled();
  });

  it('removes by device id', () => {
    controller.remove('dev-1');
    expect(registry.remove).toHaveBeenCalledWith('dev-1');
  });
});
