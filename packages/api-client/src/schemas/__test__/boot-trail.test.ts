import { LIVE_OS_SOURCES } from '@repo/utils';
import { describe, expect, it } from 'vitest';
import { DeviceBootReadinessSchema, ZoneBootReadinessSchema, ZoneControllerDhcpHealthSchema } from '../boot-readiness';
import {
  BootHandoffSchema,
  BootTrailSchema,
  ChainHitValueSchema,
  DeviceBootTrailSchema,
  DiscoveryFetchValueSchema,
  EMPTY_BOOT_HANDOFF,
  IpxeGiveUpValueSchema,
  MarkerAtValueSchema,
  PxeDecisionHashSchema,
} from '../boot-trail';
import { DeviceTokenSummarySchema } from '../device-tokens';
import { DeviceHealthCheckSchema, DeviceHealthSummarySchema } from '../health-checks';
import { LifecycleJobEventsResponseSchema } from '../jobs';

const DEVICE = '22222222-2222-2222-2222-222222222222';
const ZONE = '11111111-1111-1111-1111-111111111111';
const NOW = '2026-09-16T12:00:00.000Z';

const trail = {
  pxe: { outcome: 'offered', atMs: 1_789_500_000_000 },
  chainReached: true,
  chainAtMs: 1_789_500_008_000,
  chainDeviceMismatch: false,
  readError: null,
  handoff: EMPTY_BOOT_HANDOFF,
};

const zctrlWithDhcp = {
  instanceId: 'zctrl-b',
  online: true,
  isLeader: false,
  dhcp: { isLeader: false, hydrated: true, answering: false, pxePortBound: true },
};

describe('boot trail schemas', () => {
  it('parses a device boot trail', () => {
    const parsed = DeviceBootTrailSchema.parse({
      deviceId: DEVICE,
      pxeMac: '3c:ec:ef:1a:2b:3c',
      pxeInterface: 'eth0',
      pxeMacSource: 'address',
      candidateMacs: [],
      zoneId: ZONE,
      trail,
      bootExpected: { expected: true, since: NOW, reason: 'active-job' },
      readAt: NOW,
    });
    expect(parsed.trail.pxe?.outcome).toBe('offered');
  });

  it('rejects a pxe decision hash whose at is not digits', () => {
    expect(PxeDecisionHashSchema.safeParse({ outcome: 'offered', at: 'now' }).success).toBe(false);
  });

  it('maps an outcome this hub does not know to unrecognized and keeps a known one', () => {
    expect(PxeDecisionHashSchema.parse({ outcome: 'pxe-future', at: '1700' }).outcome).toBe('unrecognized');
    expect(PxeDecisionHashSchema.parse({ outcome: 'nak', at: '1700', mode: 'AUTHORITATIVE' })).toEqual({
      outcome: 'nak',
      at: '1700',
      mode: 'AUTHORITATIVE',
    });
  });

  it('accepts a hash without a mode and rejects OFF as a mode', () => {
    expect(PxeDecisionHashSchema.parse({ outcome: 'offered', at: '1700' }).mode).toBeUndefined();
    expect(PxeDecisionHashSchema.safeParse({ outcome: 'offered', at: '1700', mode: 'OFF' }).success).toBe(false);
    expect(PxeDecisionHashSchema.safeParse({ at: '1700' }).success).toBe(false);
  });

  it('round-trips the chain marker with and without the handoff fields', () => {
    const bare = { atMs: 1_789_500_008_000, deviceId: DEVICE };
    expect(ChainHitValueSchema.parse(bare)).toEqual(bare);
    const handoff = {
      ...bare,
      flavor: 'light',
      flavorReason: 'tag',
      kernelNetwork: 'dhcp-fallback',
      kernelIp: null,
      casperParams: 0,
      jobId: 'job-1',
    };
    expect(ChainHitValueSchema.parse(handoff)).toEqual(handoff);
    expect(ChainHitValueSchema.safeParse({ ...bare, kernelNetwork: 'bonded' }).success).toBe(false);
    expect(ChainHitValueSchema.safeParse({ ...bare, casperParams: -1 }).success).toBe(false);
    expect(ChainHitValueSchema.safeParse({ ...bare, flavor: 'medium' }).success).toBe(false);
  });

  it.each([...LIVE_OS_SOURCES, 'placeholder', 'single-flavor', 'enrich-override', 'tag', 'zone-tag'])(
    'accepts the %s flavor reason in the chain marker',
    (flavorReason) => {
      const marker = { atMs: 1_789_500_008_000, deviceId: DEVICE, flavor: 'light', flavorReason };
      expect(ChainHitValueSchema.parse(marker)).toEqual(marker);
    },
  );

  it('parses the handoff block and rejects a network mode it does not know', () => {
    const handoff = {
      flavor: 'full',
      flavorReason: 'default',
      kernelNetwork: 'dhcp-fallback',
      kernelIp: null,
      imagesFetchedAt: 1_789_500_010_000,
      isoFetchedAt: null,
      liveContactAt: null,
      chainGaveUpAt: null,
    };
    expect(BootHandoffSchema.parse(handoff)).toEqual(handoff);
    expect(BootHandoffSchema.parse(EMPTY_BOOT_HANDOFF)).toEqual(EMPTY_BOOT_HANDOFF);
    expect(BootHandoffSchema.safeParse({ ...handoff, kernelNetwork: 'bonded' }).success).toBe(false);
    expect(BootHandoffSchema.safeParse({ ...handoff, imagesFetchedAt: -1 }).success).toBe(false);
    expect(BootTrailSchema.safeParse({ ...trail, handoff: undefined }).success).toBe(false);
  });

  it('parses the marker values the zctrl writes past the chain', () => {
    expect(IpxeGiveUpValueSchema.parse({ atMs: 1_789_500_020_000, attempts: 3 })).toEqual({
      atMs: 1_789_500_020_000,
      attempts: 3,
    });
    expect(DiscoveryFetchValueSchema.parse({ atMs: 1_789_500_010_000, file: 'vmlinuz' }).file).toBe('vmlinuz');
    expect(MarkerAtValueSchema.parse({ atMs: 1_789_500_030_000 })).toEqual({ atMs: 1_789_500_030_000 });
    expect(IpxeGiveUpValueSchema.safeParse({ atMs: -1, attempts: 1 }).success).toBe(false);
  });

  it('accepts unrecognized as a trail outcome', () => {
    const parsed = BootTrailSchema.parse({ ...trail, pxe: { outcome: 'unrecognized', atMs: 1_789_500_000_000 } });
    expect(parsed.pxe?.outcome).toBe('unrecognized');
  });

  it('parses a readiness response', () => {
    const parsed = DeviceBootReadinessSchema.parse({
      deviceId: DEVICE,
      prefixId: null,
      prefixSelection: 'none',
      pxeMac: null,
      pxeInterface: 'eth0',
      pxeMacSource: 'address',
      bmcAddress: null,
      findings: [{ code: 'PXE-107', severity: 'warn', message: 'no prefix', source: 'hub-prefix', prefixId: null }],
      evaluated: { hubPrefix: false, bootTrail: true, bootedWithoutDhcp: false, gateway: false },
      trail,
    });
    expect(parsed.findings[0]?.code).toBe('PXE-107');
  });

  it('documents a selected prefix with hubPrefix false for a device with no data MAC', () => {
    const parsed = DeviceBootReadinessSchema.parse({
      deviceId: DEVICE,
      prefixId: '33333333-3333-3333-3333-333333333333',
      prefixSelection: 'primary',
      pxeMac: null,
      pxeInterface: null,
      pxeMacSource: null,
      bmcAddress: null,
      findings: [],
      evaluated: { hubPrefix: false, bootTrail: false, bootedWithoutDhcp: false, gateway: true },
      trail,
    });
    expect(parsed.prefixSelection).toBe('primary');
    expect(DeviceBootReadinessSchema.shape.prefixId.description).toContain('no data MAC still gets');
    expect(DeviceBootReadinessSchema.shape.evaluated.shape.hubPrefix.description).toBe(
      'False when the prefix DHCP checks did not run: no prefix was selected or the device has no data MAC',
    );
  });

  it('parses a zone readiness response and rejects a finding source it does not know', () => {
    const finding = {
      code: 'PXE-105',
      severity: 'error',
      message: 'no zone controller',
      source: 'bridge-health',
      prefixId: null,
    };
    const parsed = ZoneBootReadinessSchema.parse({
      zoneId: ZONE,
      ready: false,
      zoneServesDhcp: false,
      bridges: [{ instanceId: 'zctrl-a', online: true, isLeader: true, dhcp: null }, zctrlWithDhcp],
      prefixes: [
        {
          prefixId: '33333333-3333-3333-3333-333333333333',
          cidr: '10.0.1.0/24',
          role: 'PRIMARY',
          dhcpMode: null,
          gatewayAddress: null,
        },
      ],
      findings: [finding],
      evaluated: { bridgeHealth: true, gateway: true, checkedAt: NOW },
    });
    expect(parsed.findings[0]?.source).toBe('bridge-health');
    expect(parsed.bridges[1]?.dhcp).toEqual(zctrlWithDhcp.dhcp);
    expect(ZoneBootReadinessSchema.safeParse({ ...parsed, findings: [{ ...finding, source: 'ops' }] }).success).toBe(
      false,
    );
  });

  it('round-trips a zctrl dhcp health block and accepts null for a zctrl that predates it', () => {
    expect(ZoneControllerDhcpHealthSchema.parse(zctrlWithDhcp)).toEqual(zctrlWithDhcp);
    expect(ZoneControllerDhcpHealthSchema.parse({ ...zctrlWithDhcp, dhcp: null }).dhcp).toBeNull();
  });
});

describe('health schemas', () => {
  it('parses a tri-state health check row', () => {
    const parsed = DeviceHealthCheckSchema.parse({
      id: 'hc-1',
      testedAt: NOW,
      primaryReachable: true,
      bmcIcmpReachable: true,
      bmcIpmiReachable: true,
      bmcRedfishReachable: true,
      bmcCredsValid: false,
      poweredOn: true,
      brokkrLiveRunning: null,
      pxeLinkClean: null,
      reachability: 'auth-failed',
    });
    expect(parsed.brokkrLiveRunning).toBeNull();
  });

  it('parses an empty summary', () => {
    const parsed = DeviceHealthSummarySchema.parse({
      view: 'owner',
      source: 'none',
      checkedAt: null,
      checks: null,
      isHealthy: null,
      reason: null,
      icmpFiltered: false,
    });
    expect(parsed.isHealthy).toBeNull();
  });
});

describe('job events and token summaries', () => {
  it('parses a truncated events page', () => {
    const parsed = LifecycleJobEventsResponseSchema.parse({
      data: [
        {
          id: 'e-1',
          sagaName: 'provision',
          stepName: 'power_cycle',
          operation: 'Power cycle the server',
          eventType: 'job_failed',
          status: 'failed',
          result: 'not-an-object',
          error: 'BMC did not answer',
          attempt: 1,
          deadlineAtMs: null,
          warning: null,
          occurredAt: NOW,
          recordedAt: NOW,
          origin: 'bridge',
        },
      ],
      meta: { truncated: true, cap: 500 },
    });
    expect(parsed.meta.truncated).toBe(true);
    expect(parsed.data[0]?.operation).toBe('Power cycle the server');
  });

  it('strips revokedNote and issuedBy from a token summary', () => {
    const summary = DeviceTokenSummarySchema.parse({
      id: '33333333-3333-3333-3333-333333333333',
      deviceId: DEVICE,
      context: 'BROKKR_LIVE',
      displayId: 'ab12',
      status: 'ACTIVE',
      rotationGeneration: 0,
      expiresAt: null,
      lastUsedAt: NOW,
      lastUsedIp: '10.40.1.23',
      revokedAt: null,
      revokedReason: null,
      createdAt: NOW,
    });
    expect('issuedBy' in summary).toBe(false);
  });
});
