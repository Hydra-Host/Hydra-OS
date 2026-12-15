import { describe, expect, it } from 'vitest';
import { LIVE_OS_SLUGS, SCAN_FAILURE_REASON_LIST } from '@repo/utils';
import { EMPTY_BOOT_HANDOFF } from '../boot-trail';
import {
  CommissioningBootTrailQuerySchema,
  CommissioningBootTrailResponseSchema,
  CommissioningDeviceInputSchema,
  CommissioningEnrichResponseSchema,
  CommissioningEnrichStatusResponseSchema,
  CommissioningScanPollResponseSchema,
  CommissioningScanProgressSchema,
  CommissioningScanRequestSchema,
  SagaStepSchema,
  ScannedDeviceSchema,
  ScanSubnetStateSchema,
} from '../commissioning';
import { IpxeBuildTargetSchema } from '../ipam';

const NOW = '2026-09-16T12:00:00.000Z';

const COMPLETE_SUBNET = {
  subnet: '10.0.0.0/24',
  status: 'complete',
  startedAtMs: 1_700_000_000_000,
  runningAtMs: 1_700_000_001_000,
  deadlineAtMs: 1_700_000_121_000,
  budgetMs: 120_000,
  completedAtMs: 1_700_000_005_000,
  hostsFound: 2,
  knownDevices: 1,
  newDevices: 1,
  error: null,
};

const FAILED_SUBNET = {
  subnet: '10.0.1.0/24',
  status: 'failed',
  startedAtMs: 1_700_000_000_000,
  runningAtMs: 1_700_000_001_000,
  deadlineAtMs: null,
  budgetMs: null,
  completedAtMs: 1_700_000_090_000,
  hostsFound: null,
  knownDevices: null,
  newDevices: null,
  error: { reason: 'discovery_timeout', message: 'Host discovery timed out for 10.0.1.0/24' },
};

describe('CommissioningScanRequestSchema.subnets', () => {
  it('accepts omitted subnets (optional)', () => {
    expect(CommissioningScanRequestSchema.safeParse({}).success).toBe(true);
  });

  it('accepts explicit undefined subnets', () => {
    expect(CommissioningScanRequestSchema.safeParse({ subnets: undefined }).success).toBe(true);
  });

  it('accepts a valid array of CIDRs', () => {
    expect(CommissioningScanRequestSchema.safeParse({ subnets: ['10.0.0.0/24', '192.168.1.0/28'] }).success).toBe(true);
  });

  it('rejects an empty array (min 1)', () => {
    expect(CommissioningScanRequestSchema.safeParse({ subnets: [] }).success).toBe(false);
  });

  it('rejects more than 50 entries (max 50)', () => {
    const tooMany = Array.from({ length: 51 }, (_, i) => `10.0.${i}.0/24`);
    expect(CommissioningScanRequestSchema.safeParse({ subnets: tooMany }).success).toBe(false);
  });

  it('accepts exactly 50 entries', () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `10.0.${i}.0/24`);
    expect(CommissioningScanRequestSchema.safeParse({ subnets: fifty }).success).toBe(true);
  });

  it.each(['not-a-cidr', '10.0.0.0', '10.0.0.0/33', '999.0.0.0/24'])('rejects a malformed CIDR entry %s', (entry) => {
    expect(CommissioningScanRequestSchema.safeParse({ subnets: [entry] }).success).toBe(false);
  });
});

describe('CommissioningScanPollResponseSchema', () => {
  it('parses a pending status', () => {
    expect(CommissioningScanPollResponseSchema.safeParse({ status: 'pending' }).success).toBe(true);
  });

  it('parses a pending status with per-subnet progress', () => {
    const result = CommissioningScanPollResponseSchema.safeParse({
      status: 'pending',
      progress: {
        startedAtMs: 1_700_000_000_000,
        subnetsTotal: 2,
        subnetsSettled: 1,
        subnets: [COMPLETE_SUBNET, { ...FAILED_SUBNET, status: 'discovering', completedAtMs: null, error: null }],
      },
    });
    expect(result.success).toBe(true);
  });

  it('parses a complete status with result devices/total', () => {
    const result = CommissioningScanPollResponseSchema.safeParse({
      status: 'complete',
      result: {
        devices: [],
        total: 0,
        hostsTotal: 2,
        knownDevices: 1,
        partial: false,
        subnetsTotal: 1,
        subnetsFailed: 0,
        failedSubnets: [],
        subnets: [COMPLETE_SUBNET],
      },
    });
    expect(result.success).toBe(true);
  });

  it('parses a partial result that names the failed subnets with their reasons', () => {
    const result = CommissioningScanPollResponseSchema.safeParse({
      status: 'complete',
      result: {
        devices: [],
        total: 0,
        hostsTotal: 0,
        knownDevices: 0,
        partial: true,
        subnetsTotal: 2,
        subnetsFailed: 2,
        failedSubnets: [
          { subnet: '10.0.0.0/24', error: 'scan failed' },
          { subnet: '10.0.1.0/24', error: 'host discovery timed out' },
        ],
        subnets: [
          { ...FAILED_SUBNET, subnet: '10.0.0.0/24', error: { reason: 'unknown', message: 'scan failed' } },
          FAILED_SUBNET,
        ],
      },
    });
    expect(result.success).toBe(true);
  });

  it('rejects a complete result that omits the failed subnets', () => {
    const result = CommissioningScanPollResponseSchema.safeParse({
      status: 'complete',
      result: {
        devices: [],
        total: 0,
        hostsTotal: 0,
        knownDevices: 0,
        partial: true,
        subnetsTotal: 1,
        subnetsFailed: 1,
        subnets: [FAILED_SUBNET],
      },
    });
    expect(result.success).toBe(false);
  });

  it.each(['hostsTotal', 'knownDevices', 'subnets'])('rejects a complete result that omits %s', (field) => {
    const full: Record<string, unknown> = {
      devices: [],
      total: 0,
      hostsTotal: 0,
      knownDevices: 0,
      partial: false,
      subnetsTotal: 1,
      subnetsFailed: 0,
      failedSubnets: [],
      subnets: [COMPLETE_SUBNET],
    };
    const { [field]: _omitted, ...result } = full;
    expect(CommissioningScanPollResponseSchema.safeParse({ status: 'complete', result }).success).toBe(false);
  });
});

describe('ScanSubnetStateSchema', () => {
  it('parses a complete subnet with its counts and no error', () => {
    expect(ScanSubnetStateSchema.safeParse(COMPLETE_SUBNET).success).toBe(true);
  });

  it.each(SCAN_FAILURE_REASON_LIST)('accepts the registry reason %s on a failed subnet', (reason) => {
    const state = { ...FAILED_SUBNET, error: { reason, message: 'zone controller text' } };
    expect(ScanSubnetStateSchema.safeParse(state).success).toBe(true);
  });

  it('rejects a failure reason outside the registry', () => {
    const state = { ...FAILED_SUBNET, error: { reason: 'scan_failed', message: 'zone controller text' } };
    expect(ScanSubnetStateSchema.safeParse(state).success).toBe(false);
  });

  it('rejects a status outside the enum', () => {
    expect(ScanSubnetStateSchema.safeParse({ ...COMPLETE_SUBNET, status: 'running' }).success).toBe(false);
  });

  it('requires every timing field, nullable but present', () => {
    const { deadlineAtMs: _omitted, ...rest } = COMPLETE_SUBNET;
    expect(ScanSubnetStateSchema.safeParse(rest).success).toBe(false);
  });
});

describe('CommissioningScanProgressSchema', () => {
  it('accepts a null session start for a session stored before timing', () => {
    const progress = { startedAtMs: null, subnetsTotal: 1, subnetsSettled: 0, subnets: [COMPLETE_SUBNET] };
    expect(CommissioningScanProgressSchema.safeParse(progress).success).toBe(true);
  });

  it('rejects a progress view without its subnet list', () => {
    expect(
      CommissioningScanProgressSchema.safeParse({ startedAtMs: null, subnetsTotal: 1, subnetsSettled: 0 }).success,
    ).toBe(false);
  });
});

const VALID_SCANNED_DEVICE = {
  id: null,
  bmcMac: 'aa:bb:cc:dd:ee:ff',
  bmcIp: '10.0.0.5',
  nicMac: '11:22:33:44:55:66',
  nicIp: '10.0.1.5',
  hasIpmi: true,
  hasRedfish: false,
  serial: 'SN12345',
  boardSerial: 'BSN12345',
  chassisSerial: 'CSN12345',
  manufacturer: 'Acme',
  enriched: true,
  commissioningStatus: 'Detected',
};

describe('ScannedDeviceSchema', () => {
  it('parses a representative valid object', () => {
    expect(ScannedDeviceSchema.safeParse(VALID_SCANNED_DEVICE).success).toBe(true);
  });

  it.each(['Detected', 'InProgress', 'Done', 'Failed'])('accepts commissioningStatus enum member %s', (status) => {
    expect(ScannedDeviceSchema.safeParse({ ...VALID_SCANNED_DEVICE, commissioningStatus: status }).success).toBe(true);
  });

  it('rejects an unknown commissioningStatus', () => {
    expect(ScannedDeviceSchema.safeParse({ ...VALID_SCANNED_DEVICE, commissioningStatus: 'Unknown' }).success).toBe(
      false,
    );
  });
});

describe('CommissioningDeviceInputSchema', () => {
  const VALID_INPUT = {
    bmcMac: 'aa:bb:cc:dd:ee:ff',
    bmcIp: '10.0.0.5',
    bmcUsername: 'admin',
    bmcPassword: 'secret',
  };

  it('accepts the required credential fields alone', () => {
    expect(CommissioningDeviceInputSchema.safeParse(VALID_INPUT).success).toBe(true);
  });

  it.each<keyof typeof VALID_INPUT>(['bmcMac', 'bmcIp', 'bmcUsername', 'bmcPassword'])('rejects when required field %s is omitted', (field) => {
    const { [field]: _omitted, ...rest } = VALID_INPUT;
    expect(CommissioningDeviceInputSchema.safeParse(rest).success).toBe(false);
  });

  it('accepts the optional fields when present', () => {
    const withOptionals = {
      ...VALID_INPUT,
      nicMac: '11:22:33:44:55:66',
      nicIp: '10.0.1.5',
      osIp: '10.0.2.5',
      serial: 'SN12345',
      liveOs: 'brokkr-live-light',
      ipxeBuildTarget: 'SNP',
      purgeTtys: true,
      bootDevice: 'cdrom',
    };
    expect(CommissioningDeviceInputSchema.safeParse(withOptionals).success).toBe(true);
  });

  it('accepts the input when optional fields are absent', () => {
    expect(CommissioningDeviceInputSchema.safeParse(VALID_INPUT).success).toBe(true);
  });

  it.each(LIVE_OS_SLUGS)('accepts liveOs %s', (liveOs) => {
    expect(CommissioningDeviceInputSchema.safeParse({ ...VALID_INPUT, liveOs }).success).toBe(true);
  });

  it('rejects an unknown liveOs', () => {
    expect(CommissioningDeviceInputSchema.safeParse({ ...VALID_INPUT, liveOs: 'brokkr-discovery' }).success).toBe(
      false,
    );
  });

  it.each(IpxeBuildTargetSchema.options)('accepts ipxeBuildTarget %s', (ipxeBuildTarget) => {
    expect(CommissioningDeviceInputSchema.safeParse({ ...VALID_INPUT, ipxeBuildTarget }).success).toBe(true);
  });

  it.each(['UEFI', 'snp'])(
    'rejects ipxeBuildTarget %s, which DHCP could not derive a boot file for',
    (ipxeBuildTarget) => {
      expect(CommissioningDeviceInputSchema.safeParse({ ...VALID_INPUT, ipxeBuildTarget }).success).toBe(false);
    },
  );

  it.each(['pxe', 'cdrom'])('accepts bootDevice %s', (bootDevice) => {
    expect(CommissioningDeviceInputSchema.safeParse({ ...VALID_INPUT, bootDevice }).success).toBe(true);
  });

  it.each(['disk', 'bios'])('rejects bootDevice %s, which commissioning cannot boot the live OS from', (bootDevice) => {
    expect(CommissioningDeviceInputSchema.safeParse({ ...VALID_INPUT, bootDevice }).success).toBe(false);
  });

  it('rejects a non-boolean purgeTtys', () => {
    expect(CommissioningDeviceInputSchema.safeParse({ ...VALID_INPUT, purgeTtys: 'true' }).success).toBe(false);
  });
});

describe('CommissioningEnrichResponseSchema', () => {
  it('accepts the enqueued plan', () => {
    expect(CommissioningEnrichResponseSchema.safeParse({ success: true, planId: 'p1' }).success).toBe(true);
  });

  it('rejects a failed flag, which is an error response instead', () => {
    expect(CommissioningEnrichResponseSchema.safeParse({ success: false, planId: 'p1' }).success).toBe(false);
  });
});

describe('CommissioningEnrichStatusResponseSchema', () => {
  it.each(['pending', 'complete', 'failed', 'expired', 'unknown'])('accepts the status %s', (status) => {
    expect(CommissioningEnrichStatusResponseSchema.safeParse({ status, error: null }).success).toBe(true);
  });

  it('rejects a status outside the enum', () => {
    expect(CommissioningEnrichStatusResponseSchema.safeParse({ status: 'processing', error: null }).success).toBe(
      false,
    );
  });
});

describe('CommissioningBootTrailQuerySchema', () => {
  it('accepts an empty query', () => {
    expect(CommissioningBootTrailQuerySchema.safeParse({}).success).toBe(true);
  });

  it('accepts an ISO datetime for expectedSince', () => {
    expect(CommissioningBootTrailQuerySchema.safeParse({ expectedSince: NOW }).success).toBe(true);
  });

  it('rejects an expectedSince that is not a datetime', () => {
    expect(CommissioningBootTrailQuerySchema.safeParse({ expectedSince: 'yesterday' }).success).toBe(false);
  });
});

describe('CommissioningBootTrailResponseSchema', () => {
  const response = {
    zoneId: '11111111-1111-1111-1111-111111111111',
    bmcIp: '10.0.0.10',
    pxeMac: '3c:ec:ef:1a:2b:3c',
    pxeMacSource: 'address',
    candidateMacs: ['aa:bb:cc:dd:ee:ff'],
    trail: {
      pxe: { outcome: 'offered', atMs: 1_789_500_000_000 },
      chainReached: true,
      chainAtMs: 1_789_500_008_000,
      chainDeviceMismatch: false,
      readError: null,
      handoff: EMPTY_BOOT_HANDOFF,
    },
    bootExpected: { expected: true, since: NOW, reason: 'active-job' },
    evaluated: { bootTrail: true, gateway: false },
    readAt: NOW,
  };

  it('round-trips a trail read for a machine the pending record named', () => {
    expect(CommissioningBootTrailResponseSchema.parse(response)).toEqual(response);
  });

  it('accepts a read with no bmc address and no candidate MAC', () => {
    const bare = { ...response, bmcIp: null, pxeMac: null, pxeMacSource: null, candidateMacs: [] };
    expect(CommissioningBootTrailResponseSchema.parse(bare)).toEqual(bare);
  });

  it('rejects a MAC source it does not know', () => {
    expect(CommissioningBootTrailResponseSchema.safeParse({ ...response, pxeMacSource: 'guess' }).success).toBe(false);
  });
});

describe('SagaStepSchema.reason', () => {
  const step = {
    name: 'phone_home',
    operation: 'Wait for phone home',
    status: 'failed',
    phase: 'provision',
    startedAt: null,
    completedAt: null,
    error: 'ONB-02 The installed OS never phoned home within 30m 0s',
    deadlineAtMs: null,
  };

  it('carries a structured reason beside the error text', () => {
    const reason = { code: 'ONB-02', stage: null, detail: 'The installed OS never phoned home within 30m 0s' };
    expect(SagaStepSchema.safeParse({ ...step, reason }).success).toBe(true);
  });

  it('accepts a step without a reason', () => {
    expect(SagaStepSchema.safeParse(step).success).toBe(true);
    expect(SagaStepSchema.safeParse({ ...step, reason: null }).success).toBe(true);
  });
});
