// Firewall rendering no longer depends on NetBird's account-range API: the overlay interface rule already
// admits NetBird-tunneled traffic, so rendering must succeed with no NetBird plugin involved at all.
import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DeviceFirewallRulesResponseSchema } from '@repo/api-client';
import { DeviceRole, ZoneNetworkType } from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceContextBuilder } from '../../device-context/device-context.builder';
import { buildFirewallApplyPayload, type FirewallApplyMissingCode } from '../apply-payload';
import { FirewallService } from '../service';
import { buildContext } from './context-fixture';

vi.mock('../apply-payload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../apply-payload')>();
  return { ...actual, buildFirewallApplyPayload: vi.fn(actual.buildFirewallApplyPayload) };
});

const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';
const CONTEXT = {
  device: { id: DEVICE_ID, role: DeviceRole.Bridge, zone: { networkType: ZoneNetworkType.FLAT }, interfaces: [] },
  ipam: { prefixes: [], gateways: [], vlans: [], vrfs: [], l3RouteIps: [], vrfPrefixes: [] },
  tagAssignments: [],
  cabledInterfaceIds: [],
  prefixByIpId: {},
};

describe('FirewallService', () => {
  const build = vi.fn();
  const logger = { debug: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let service: FirewallService;

  beforeEach(async () => {
    vi.clearAllMocks();
    build.mockResolvedValue(CONTEXT);
    const module = await Test.createTestingModule({
      providers: [
        FirewallService,
        { provide: DeviceContextBuilder, useValue: { build } },
        { provide: `LoggerService${FirewallService.name}`, useValue: logger },
      ],
    }).compile();
    service = module.get(FirewallService);
  });

  it('renders from the zone-scoped context regardless of the NetBird account range', async () => {
    const result = await service.renderForDevice(DEVICE_ID, 'ufw');

    expect(build).toHaveBeenCalledWith(DEVICE_ID, { orgAgnosticPrefixes: true });
    expect(result).toMatchObject({ deviceId: DEVICE_ID, isVpc: false, format: 'ufw' });
    expect(DeviceFirewallRulesResponseSchema.parse(result)).toEqual(result);
    expect(result.blocks.map((b) => [b.id, b.vpcOnly])).toEqual([
      ['firewall-rules', false],
      ['firewall-defaults', false],
    ]);
  });

  describe('renderForDevice shows the apply payload rules', () => {
    const AGENT_ONLY = {
      hubPathInterface: 'eno1',
      interfaces: [
        { name: 'enp1s0', ips: [{ id: 'ip-1', address: '10.0.0.5/24', prefixId: 'p-a' }] },
        { name: 'eno1', ips: [{ id: 'ip-2', address: '192.0.2.10/24', prefixId: 'p-up' }] },
      ],
      prefixes: [
        { id: 'p-a', cidr: '10.0.0.0/24' },
        { id: 'p-up', cidr: '192.0.2.0/24', gateway: true },
      ],
    };
    const commands = async (format: 'ufw' | 'iptables') =>
      (await service.renderForDevice(DEVICE_ID, format)).blocks.flatMap((b) => b.commands.map((c) => c.command));

    it('leads a zone controller ufw ruleset with the wt0 allows and carries the roleless zone network', async () => {
      build.mockResolvedValue(buildContext(AGENT_ONLY));

      const rules = await commands('ufw');

      expect(rules.slice(0, 3)).toEqual([
        'ufw --force reset',
        "ufw allow in on wt0 comment 'Netbird'",
        "ufw route allow in on wt0 comment 'Netbird'",
      ]);
      expect(rules).toContain("ufw allow from 10.0.0.0/24 comment 'zone network'");
      expect(rules.join('\n')).not.toContain('192.0.2.0/24');
    });

    it('does the same in the iptables dialect', async () => {
      build.mockResolvedValue(buildContext(AGENT_ONLY));

      const rules = (await commands('iptables')).join('\n');

      expect(rules).toContain('iptables -A INPUT -i wt0 -m comment --comment "Netbird" -j ACCEPT');
      expect(rules).toContain('iptables -A FORWARD -i wt0 -m comment --comment "Netbird" -j ACCEPT');
      expect(rules).toContain('iptables -A INPUT -s 10.0.0.0/24 -m comment --comment "zone network" -j ACCEPT');
    });

    it('renders the sources the payload carries', async () => {
      build.mockResolvedValue(buildContext(AGENT_ONLY));
      const result = await service.renderApplyPayloadForDevice(DEVICE_ID);
      if (!result.ok) throw new Error('expected a payload');

      const payloadSources = result.payload.incoming
        .filter((r) => r.action === 'accept' && r.source !== undefined && !r.ports)
        .map((r) => r.source);
      expect(payloadSources).toEqual(['10.0.0.0/24']);
      expect(
        (await commands('ufw')).filter((c) => c.startsWith('ufw allow from ') && !c.includes(' to any port ')),
      ).toEqual(["ufw allow from 10.0.0.0/24 comment 'zone network'"]);
    });

    it('keeps the plain plan for a device that is not a zone controller', async () => {
      const ctx = buildContext(AGENT_ONLY);
      build.mockResolvedValue({ ...ctx, device: { ...ctx.device, role: DeviceRole.Server } });

      const rules = (await commands('ufw')).join('\n');

      expect(rules).not.toContain('wt0');
      expect(rules).not.toContain('10.0.0.0/24');
    });
  });

  describe('renderApplyPayloadForDevice', () => {
    it('returns the missing inputs, not a payload, for a device with no interfaces', async () => {
      const result = await service.renderApplyPayloadForDevice(DEVICE_ID);

      expect(build).toHaveBeenCalledWith(DEVICE_ID, { orgAgnosticPrefixes: true });
      expect(result).toEqual({
        ok: false,
        missing: [
          expect.objectContaining({ code: 'no_zctrl_networks' }),
          expect.objectContaining({ code: 'no_hub_path_interface' }),
        ],
      });
    });

    it.each([...Object.values(DeviceRole).filter((role) => role !== DeviceRole.Bridge), null])(
      'rejects the role %s with a 400 before it plans any rules',
      async (role) => {
        build.mockResolvedValue({ ...CONTEXT, device: { ...CONTEXT.device, role } });

        await expect(service.renderApplyPayloadForDevice(DEVICE_ID)).rejects.toBeInstanceOf(BadRequestException);
        expect(buildFirewallApplyPayload).not.toHaveBeenCalled();
      },
    );

    it('plans a zone controller', async () => {
      await service.renderApplyPayloadForDevice(DEVICE_ID);

      expect(buildFirewallApplyPayload).toHaveBeenCalledTimes(1);
    });

    it('logs an inventory refusal once as a warning, with codes and paths only', async () => {
      await service.renderApplyPayloadForDevice(DEVICE_ID);

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        `Firewall apply payload refused for device ${DEVICE_ID}: no_zctrl_networks, no_hub_path_interface`,
      );
      expect(logger.error).not.toHaveBeenCalled();
    });

    describe('log level by refusal code', () => {
      const refuse = (...codes: FirewallApplyMissingCode[]) => {
        vi.mocked(buildFirewallApplyPayload).mockReturnValueOnce({
          ok: false,
          missing: codes.map((code) => ({ code, message: 'm' })),
        });
        return service.renderApplyPayloadForDevice(DEVICE_ID);
      };

      it.each(['unmappable_rule', 'default_unset', 'forwarding_unset', 'payload_schema_invalid'] as const)(
        'logs %s once as an error',
        async (code) => {
          await refuse(code);

          expect(logger.error).toHaveBeenCalledTimes(1);
          expect(logger.warn).not.toHaveBeenCalled();
        },
      );

      it.each([
        'no_zctrl_networks',
        'vpc_oob_upstream_interface_untagged',
        'vpc_oob_prefix_missing',
        'no_hub_path_interface',
      ] as const)('logs %s once as a warning', async (code) => {
        await refuse(code);

        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.error).not.toHaveBeenCalled();
      });

      it('logs a mix of inventory gaps and a defect once as an error', async () => {
        await refuse('no_hub_path_interface', 'unmappable_rule', 'no_zctrl_networks');

        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining('no_hub_path_interface, unmappable_rule, no_zctrl_networks'),
        );
        expect(logger.warn).not.toHaveBeenCalled();
      });
    });

    describe('a payload the protocol schema refuses', () => {
      const SENTINELS = ['sentinel-iface', '198.51.100.77', 'sentinel-comment'];
      const refused = () =>
        buildContext({
          hubPathInterface: '-sentinel-iface',
          interfaces: [
            { name: 'sentinel0', ips: [{ id: 'ip-1', address: '198.51.100.77/24', prefixId: 'p-primary' }] },
          ],
          prefixes: [{ id: 'p-primary', cidr: '198.51.100.0/24', roleSlug: 'primary' }],
        });

      it('logs once as an error with the code and path', async () => {
        build.mockResolvedValue(refused());

        await service.renderApplyPayloadForDevice(DEVICE_ID);

        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining('payload_schema_invalid@protected_interface'),
        );
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it('logs the value-free detail after the path', async () => {
        vi.mocked(buildFirewallApplyPayload).mockReturnValueOnce({
          ok: false,
          missing: [
            { code: 'payload_schema_invalid', message: 'secret text', path: 'incoming', detail: 'too_big' },
            { code: 'payload_schema_invalid', message: 'secret text', path: 'incoming', detail: 'custom' },
            { code: 'unmappable_rule', message: 'secret text', path: 'blocks.b.rules.0' },
          ],
        });

        await service.renderApplyPayloadForDevice(DEVICE_ID);

        expect(logger.error).toHaveBeenCalledWith(
          `Firewall apply payload refused for device ${DEVICE_ID}: payload_schema_invalid@incoming#too_big, payload_schema_invalid@incoming#custom, unmappable_rule@blocks.b.rules.0`,
        );
      });

      it('never writes an interface, address or rule value to the log', async () => {
        build.mockResolvedValue(refused());

        await service.renderApplyPayloadForDevice(DEVICE_ID);

        const logged = JSON.stringify([...logger.warn.mock.calls, ...logger.error.mock.calls]);
        for (const sentinel of SENTINELS) expect(logged).not.toContain(sentinel);
      });
    });

    it('logs nothing at warning or error level for a complete device', async () => {
      build.mockResolvedValue(
        buildContext({
          hubPathInterface: 'eno1',
          interfaces: [{ name: 'enp1s0', ips: [{ id: 'ip-1', address: '10.0.0.5/24', prefixId: 'p-primary' }] }],
          prefixes: [{ id: 'p-primary', cidr: '10.0.0.0/24', roleSlug: 'primary' }],
        }),
      );

      await service.renderApplyPayloadForDevice(DEVICE_ID);

      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    describe('a payload built from the roleless zone fallback', () => {
      const agentOnly = (zones: { a?: string | null } = {}) =>
        buildContext({
          hubPathInterface: 'eno1',
          interfaces: [
            { name: 'enp1s0', ips: [{ id: 'ip-1', address: '10.0.0.5/24', prefixId: 'p-a' }] },
            { name: 'eno1', ips: [{ id: 'ip-2', address: '192.0.2.10/24', prefixId: 'p-up' }] },
          ],
          prefixes: [
            { id: 'p-a', cidr: '10.0.0.0/24', zoneId: zones.a },
            { id: 'p-up', cidr: '192.0.2.0/24', gateway: true },
          ],
        });

      it('logs a count only, never a network', async () => {
        build.mockResolvedValue(agentOnly());

        const result = await service.renderApplyPayloadForDevice(DEVICE_ID);

        expect(result.ok).toBe(true);
        expect(logger.log).toHaveBeenCalledTimes(1);
        expect(logger.log).toHaveBeenCalledWith(
          `Firewall apply payload for device ${DEVICE_ID} built from 1 roleless zone networks`,
        );
        expect(JSON.stringify(logger.log.mock.calls)).not.toMatch(/10\.0\.0|192\.0\.2/);
      });

      it('logs nothing at info level for a payload built from roles', async () => {
        build.mockResolvedValue(
          buildContext({
            hubPathInterface: 'eno1',
            interfaces: [{ name: 'enp1s0', ips: [{ id: 'ip-1', address: '10.0.0.5/24', prefixId: 'p-primary' }] }],
            prefixes: [{ id: 'p-primary', cidr: '10.0.0.0/24', roleSlug: 'primary' }],
          }),
        );

        await service.renderApplyPayloadForDevice(DEVICE_ID);

        expect(logger.log).not.toHaveBeenCalled();
      });

      it('logs no count for a refusal', async () => {
        build.mockResolvedValue(agentOnly({ a: 'zone-2' }));

        await service.renderApplyPayloadForDevice(DEVICE_ID);

        expect(logger.log).not.toHaveBeenCalled();
      });
    });

    it('returns the validated payload for a complete device', async () => {
      build.mockResolvedValue(
        buildContext({
          hubPathInterface: 'eno1',
          interfaces: [{ name: 'enp1s0', ips: [{ id: 'ip-1', address: '10.0.0.5/24', prefixId: 'p-primary' }] }],
          prefixes: [{ id: 'p-primary', cidr: '10.0.0.0/24', roleSlug: 'primary' }],
        }),
      );

      const result = await service.renderApplyPayloadForDevice(DEVICE_ID);

      expect(result).toMatchObject({ ok: true, payload: { apply: false, protected_interface: 'eno1' } });
    });
  });
});
