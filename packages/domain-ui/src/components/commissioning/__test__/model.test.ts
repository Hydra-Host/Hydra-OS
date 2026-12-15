import {
  CommissioningDeviceInputSchema,
  type CommissioningProgressItem,
  type SagaStep,
  type ScannedDevice,
  type ScanSubnetState,
  type ZoneLiveOs,
} from '@repo/api-client';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildPhases,
  buildScanBody,
  commissionPayload,
  compareSortCell,
  CredentialsByKeySchema,
  deriveCommissioningStatus,
  DeviceCredentialsSchema,
  deviceKey,
  effectiveSubnetSelection,
  EMPTY_CREDS,
  emptyScanLines,
  formatMacInput,
  getPhaseStatus,
  identityKey,
  ipxeTargetOverride,
  liveOsChoices,
  liveOsLabel,
  liveOsOverride,
  matchedProgressItem,
  mergeDevices,
  normalizeMac,
  partialScanFromSubnets,
  PartialScanSchema,
  partialScanWarning,
  phaseFraction,
  readStored,
  replaceDevicesInSubnets,
  sameBmc,
  scanFailureLine,
  ScanSummarySchema,
  summarizeSubnets,
  toggleSubnet,
  upsertDevice,
  writeStored,
  type ScanSummary,
} from '../model';

const NOW = Date.parse('2026-06-26T01:00:00.000Z');

function mkStep(overrides: Partial<SagaStep> = {}): SagaStep {
  return {
    name: 'step',
    operation: 'Step',
    status: 'pending',
    phase: 'commission',
    startedAt: null,
    completedAt: null,
    error: null,
    deadlineAtMs: null,
    ...overrides,
  };
}

function mkItem(overrides: Partial<CommissioningProgressItem> = {}): CommissioningProgressItem {
  return {
    deviceId: 'dev-1',
    bmcMac: 'AA:BB:CC:DD:EE:FF',
    bmcIp: '10.0.0.5',
    nicMac: null,
    nicIp: null,
    serial: null,
    deviceStatus: 'PLANNED',
    zoneId: 'zone-1',
    zoneOnline: true,
    lifecycleFailed: false,
    lifecycleQualified: false,
    sagaSteps: [],
    cancelledAttempts: 0,
    createdAt: '2026-06-26T00:00:00.000Z',
    updatedAt: '2026-06-26T00:00:00.000Z',
    ...overrides,
  };
}

function mkScanned(overrides: Partial<ScannedDevice> = {}): ScannedDevice {
  return {
    id: null,
    bmcMac: '',
    bmcIp: '',
    nicMac: '',
    nicIp: '',
    hasIpmi: false,
    hasRedfish: false,
    serial: '',
    boardSerial: '',
    chassisSerial: '',
    manufacturer: '',
    enriched: false,
    enrichmentRead: 'ok',
    commissioningStatus: 'Detected',
    ...overrides,
  };
}

function mkSubnetState(overrides: Partial<ScanSubnetState> & { subnet: string }): ScanSubnetState {
  return {
    status: 'complete',
    startedAtMs: null,
    runningAtMs: null,
    deadlineAtMs: null,
    budgetMs: null,
    completedAtMs: null,
    hostsFound: null,
    knownDevices: null,
    newDevices: null,
    error: null,
    ...overrides,
  };
}

describe('normalizeMac', () => {
  it('strips colon/dash/dot separators and lowercases', () => {
    expect(normalizeMac('AA:BB:CC:DD:EE:FF')).toBe('aabbccddeeff');
    expect(normalizeMac('aa-bb.cc-dd')).toBe('aabbccdd');
  });
  it('returns empty string for null/undefined', () => {
    expect(normalizeMac(null)).toBe('');
    expect(normalizeMac(undefined)).toBe('');
  });
});

describe('formatMacInput', () => {
  it('upper-cases and colon-groups any separator style', () => {
    expect(formatMacInput('aabbccddeeff')).toBe('AA:BB:CC:DD:EE:FF');
    expect(formatMacInput('aa:bb:cc:dd:ee:ff')).toBe('AA:BB:CC:DD:EE:FF');
    expect(formatMacInput('aabb.ccdd.eeff')).toBe('AA:BB:CC:DD:EE:FF');
  });
  it('drops non-hex characters', () => {
    expect(formatMacInput('zzaabb')).toBe('AA:BB');
  });
  it('truncates to 6 octets (12 hex digits)', () => {
    expect(formatMacInput('aabbccddeeff0011')).toBe('AA:BB:CC:DD:EE:FF');
  });
  it('handles partial and empty input', () => {
    expect(formatMacInput('a')).toBe('A');
    expect(formatMacInput('')).toBe('');
  });
});

describe('identityKey', () => {
  it('prefers a normalized MAC over IP', () => {
    expect(identityKey('AA:BB:CC:DD:EE:FF', '10.0.0.5')).toBe('mac:aabbccddeeff');
    expect(identityKey('aa-bb-cc-dd-ee-ff', null)).toBe('mac:aabbccddeeff');
  });
  it('falls back to the host portion of the IP (mask stripped, lowercased) when no MAC', () => {
    expect(identityKey(null, '10.0.0.5/24')).toBe('ip:10.0.0.5');
    expect(identityKey('', 'FE80::1')).toBe('ip:fe80::1');
  });
  it('returns empty string when neither is present', () => {
    expect(identityKey(null, null)).toBe('');
    expect(identityKey('', '')).toBe('');
  });
});

describe('sameBmc', () => {
  it('matches a scanned row to a commissioning row by mac or ip', () => {
    const item = mkItem({ bmcMac: 'AA:BB:CC:DD:EE:FF', bmcIp: '10.0.0.5' });
    expect(sameBmc(mkScanned({ bmcMac: '', bmcIp: '10.0.0.5' }), item)).toBe(true);
    expect(sameBmc(mkScanned({ bmcMac: 'aa-bb-cc-dd-ee-ff', bmcIp: '10.0.0.9' }), item)).toBe(true);
    expect(sameBmc(mkScanned({ bmcMac: '', bmcIp: '10.0.0.6' }), item)).toBe(false);
    expect(sameBmc(mkScanned({ bmcMac: '11:22:33:44:55:66', bmcIp: '10.0.0.6' }), item)).toBe(false);
    expect(sameBmc(mkScanned({ bmcMac: '', bmcIp: '' }), mkItem({ bmcMac: null, bmcIp: null }))).toBe(false);
  });
});

describe('matchedProgressItem', () => {
  it('pairs a scanned bmc with its commissioning row, and with the oldest when two rows claim it', () => {
    const byIp = mkItem({ deviceId: 'by-ip', bmcMac: null, bmcIp: '10.0.0.5', createdAt: '2026-01-02T00:00:00Z' });
    const byMac = mkItem({ deviceId: 'by-mac', bmcIp: '10.0.0.9', createdAt: '2026-01-01T00:00:00Z' });
    const scanned = mkScanned({ bmcMac: 'aa-bb-cc-dd-ee-ff', bmcIp: '10.0.0.5' });

    expect(matchedProgressItem(scanned, [byIp, byMac])?.deviceId).toBe('by-mac');
    expect(matchedProgressItem(scanned, [byIp])?.deviceId).toBe('by-ip');
    expect(matchedProgressItem(mkScanned({ bmcMac: '', bmcIp: '10.0.0.6' }), [byIp, byMac])).toBeUndefined();
  });
});

describe('deviceKey', () => {
  it('prefers bmcIp, then bmcMac, and ignores the nic mac enrichment fills in', () => {
    expect(deviceKey(mkScanned({ bmcMac: 'AA', nicMac: 'BB', bmcIp: '1.1.1.1' }))).toBe('1.1.1.1');
    expect(deviceKey(mkScanned({ bmcMac: '', nicMac: 'BB', bmcIp: '1.1.1.1' }))).toBe('1.1.1.1');
    expect(deviceKey(mkScanned({ bmcMac: 'AA', nicMac: 'BB', bmcIp: '' }))).toBe('AA');
  });

  it('keeps the row key when the refresh fills its bmc mac', () => {
    const scanned = mkScanned({ bmcMac: '', nicMac: '', bmcIp: '192.168.105.14' });
    const refreshed = { ...scanned, enriched: true, bmcMac: 'AA:BB:CC:DD:EE:FF', nicMac: 'CC' };
    expect(deviceKey(refreshed)).toBe(deviceKey(scanned));
  });
});

describe('mergeDevices', () => {
  it('replaces the refreshed rows by key and keeps every other row as scanned', () => {
    const a = mkScanned({ bmcMac: 'AA', bmcIp: '10.0.0.1' });
    const b = mkScanned({ bmcMac: 'BB', bmcIp: '10.0.0.2' });
    const refreshedB = { ...b, enriched: true, nicMac: 'CC' };
    expect(mergeDevices([a, b], [refreshedB])).toEqual([a, refreshedB]);
  });

  it('reaches a row with no bmc mac when the refresh fills its nic mac', () => {
    const scanned = mkScanned({ bmcMac: '', nicMac: '', bmcIp: '192.168.105.15' });
    const refreshed = { ...scanned, enriched: true, nicMac: '52:54:00:da:00:06', nicIp: '192.168.200.105' };
    expect(mergeDevices([scanned], [refreshed])).toEqual([refreshed]);
  });

  it('reaches a row by bmc ip when the refresh fills its bmc mac', () => {
    const scanned = mkScanned({ bmcMac: '', nicMac: '', bmcIp: '192.168.105.14' });
    const refreshed = { ...scanned, enriched: true, bmcMac: 'AA:BB:CC:DD:EE:FF', nicMac: 'CC' };
    expect(mergeDevices([scanned], [refreshed])).toEqual([refreshed]);
  });
});

describe('upsertDevice', () => {
  it('replaces a stale in-progress row with the restored one at the same index', () => {
    const before = mkScanned({ bmcMac: 'AA', bmcIp: '10.0.0.1' });
    const stale = mkScanned({ bmcMac: 'BB', bmcIp: '10.0.0.2', commissioningStatus: 'InProgress' });
    const after = mkScanned({ bmcMac: 'CC', bmcIp: '10.0.0.3' });
    const restored = mkScanned({ bmcMac: 'BB', bmcIp: '10.0.0.2', enriched: true, commissioningStatus: 'Detected' });

    const result = upsertDevice([before, stale, after], restored);

    expect(result).toEqual([before, restored, after]);
    expect(result.some((d) => d.commissioningStatus === 'InProgress')).toBe(false);
  });

  it('appends the restored row when no row has its key', () => {
    const a = mkScanned({ bmcMac: 'AA', bmcIp: '10.0.0.1' });
    const restored = mkScanned({ bmcMac: 'BB', bmcIp: '10.0.0.2' });
    expect(upsertDevice([a], restored)).toEqual([a, restored]);
  });

  it('leaves every row with a different key as the same object', () => {
    const a = mkScanned({ bmcMac: 'AA', bmcIp: '10.0.0.1' });
    const b = mkScanned({ bmcMac: 'BB', bmcIp: '10.0.0.2' });
    const restored = mkScanned({ bmcMac: 'BB', bmcIp: '10.0.0.2', enriched: true });
    const result = upsertDevice([a, b], restored);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(restored);
  });
});

describe('summarizeSubnets', () => {
  it('joins subnets comma-separated up to the shown limit', () => {
    expect(summarizeSubnets([])).toBe('');
    expect(summarizeSubnets(['10.99.1.0/24'])).toBe('10.99.1.0/24');
    expect(summarizeSubnets(['10.99.1.0/24', '10.0.9.0/24'])).toBe('10.99.1.0/24, 10.0.9.0/24');
  });
  it('collapses overflow into a +N suffix', () => {
    expect(summarizeSubnets(['a/24', 'b/24', 'c/24'])).toBe('a/24, b/24 +1');
    expect(summarizeSubnets(['a/24', 'b/24', 'c/24', 'd/24'])).toBe('a/24, b/24 +2');
  });
  it('respects a custom shown limit', () => {
    expect(summarizeSubnets(['a/24', 'b/24', 'c/24'], 1)).toBe('a/24 +2');
  });
});

describe('effectiveSubnetSelection', () => {
  it('selects every available subnet when the selection is null', () => {
    expect(effectiveSubnetSelection(null, ['a/24', 'b/24'])).toEqual(['a/24', 'b/24']);
    expect(effectiveSubnetSelection(null, [])).toEqual([]);
  });
  it('drops selected subnets that are no longer available', () => {
    expect(effectiveSubnetSelection(['a/24', 'stale/24'], ['a/24', 'b/24'])).toEqual(['a/24']);
  });
  it('keeps an explicit empty selection empty', () => {
    expect(effectiveSubnetSelection([], ['a/24'])).toEqual([]);
  });
});

describe('toggleSubnet', () => {
  it('materializes the all-selected default before removing a subnet', () => {
    expect(toggleSubnet(null, ['a/24', 'b/24'], 'a/24')).toEqual(['b/24']);
  });
  it('adds a subnet missing from the selection', () => {
    expect(toggleSubnet(['a/24'], ['a/24', 'b/24'], 'b/24')).toEqual(['a/24', 'b/24']);
  });
  it('removes a subnet already in the selection', () => {
    expect(toggleSubnet(['a/24', 'b/24'], ['a/24', 'b/24'], 'b/24')).toEqual(['a/24']);
  });
});

describe('buildScanBody', () => {
  it('sends an empty scan-all body when every subnet is selected', () => {
    expect(buildScanBody(['a/24', 'b/24'], ['a/24', 'b/24'])).toEqual({});
  });
  it('sends the subnets override for a partial selection', () => {
    expect(buildScanBody(['a/24'], ['a/24', 'b/24'])).toEqual({ subnets: ['a/24'] });
  });
});

describe('deriveCommissioningStatus', () => {
  it('returns Failed when the durable lifecycleFailed marker is set (even with no failed step)', () => {
    expect(deriveCommissioningStatus(mkItem({ lifecycleFailed: true }), NOW)).toBe('Failed');
  });

  it('returns Failed when any saga step failed', () => {
    expect(
      deriveCommissioningStatus(
        mkItem({ sagaSteps: [mkStep({ status: 'complete' }), mkStep({ status: 'failed' })] }),
        NOW,
      ),
    ).toBe('Failed');
  });

  it('durable lifecycleQualified wins over a stale failed saga step (Done, not Failed)', () => {
    const item = mkItem({ lifecycleQualified: true, sagaSteps: [mkStep({ status: 'failed', phase: 'provision' })] });
    expect(deriveCommissioningStatus(item, NOW)).toBe('Done');
  });

  it('durable lifecycleFailed still wins over everything', () => {
    const item = mkItem({
      lifecycleFailed: true,
      sagaSteps: [mkStep({ phase: 'deprovision', status: 'complete' })],
    });
    expect(deriveCommissioningStatus(item, NOW)).toBe('Failed');
  });

  it('returns Done from the durable lifecycleQualified marker even when saga steps have aged out', () => {
    expect(deriveCommissioningStatus(mkItem({ lifecycleQualified: true, zoneOnline: false, sagaSteps: [] }), NOW)).toBe(
      'Done',
    );
  });

  it('reports NoServer when every terminal step is complete but no server record was qualified', () => {
    const item = mkItem({
      sagaSteps: [
        mkStep({ phase: 'provision', status: 'complete' }),
        mkStep({ phase: 'deprovision', status: 'complete' }),
        mkStep({ phase: 'deprovision', status: 'complete' }),
      ],
    });
    expect(deriveCommissioningStatus(item, NOW)).toBe('NoServer');
  });

  it('keeps a retried device in progress while its new provision runs after an earlier deprovision completed', () => {
    const item = mkItem({
      sagaSteps: [
        mkStep({ phase: 'commission', status: 'complete' }),
        mkStep({ phase: 'provision', status: 'running', startedAt: '2026-06-26T00:59:30.000Z' }),
        mkStep({ phase: 'provision', status: 'pending' }),
        mkStep({ phase: 'deprovision', status: 'complete' }),
      ],
    });
    expect(deriveCommissioningStatus(item, NOW)).toBe('InProgress');
  });

  it('is neither Done nor NoServer while a terminal step is still running', () => {
    const item = mkItem({
      sagaSteps: [
        mkStep({ phase: 'deprovision', status: 'complete', completedAt: '2026-06-26T00:59:00.000Z' }),
        mkStep({ phase: 'deprovision', status: 'running', startedAt: '2026-06-26T00:59:30.000Z' }),
      ],
    });
    expect(deriveCommissioningStatus(item, NOW)).toBe('InProgress');
  });

  it('returns Stalled once the running step is past its published deadline with no step activity after it', () => {
    const item = mkItem({
      sagaSteps: [
        mkStep({ status: 'complete', startedAt: '2026-06-26T00:00:00.000Z', completedAt: '2026-06-26T00:01:00.000Z' }),
        mkStep({
          name: 'wait_for_brokkr_live',
          status: 'running',
          startedAt: '2026-06-26T00:01:00.000Z',
          deadlineAtMs: NOW - 1_000,
        }),
      ],
    });
    expect(deriveCommissioningStatus(item, NOW)).toBe('Stalled');
  });

  it('stays InProgress while the running step is inside its deadline', () => {
    const item = mkItem({
      sagaSteps: [
        mkStep({
          name: 'wait_for_brokkr_live',
          status: 'running',
          startedAt: '2026-06-26T00:59:00.000Z',
          deadlineAtMs: NOW + 60_000,
        }),
      ],
    });
    expect(deriveCommissioningStatus(item, NOW)).toBe('InProgress');
  });

  it('stays InProgress past the deadline when a later step moved after it', () => {
    const item = mkItem({
      sagaSteps: [
        mkStep({
          name: 'wait_for_brokkr_live',
          status: 'running',
          startedAt: '2026-06-26T00:00:00.000Z',
          deadlineAtMs: NOW - 120_000,
        }),
        mkStep({
          name: 'disk_wipe',
          status: 'complete',
          startedAt: '2026-06-26T00:59:00.000Z',
          completedAt: '2026-06-26T00:59:30.000Z',
        }),
      ],
    });
    expect(deriveCommissioningStatus(item, NOW)).toBe('InProgress');
  });

  it('does not read a running step without a published deadline as stalled, whatever the clock says', () => {
    const item = mkItem({
      zoneOnline: false,
      updatedAt: '2026-06-25T00:00:00.000Z',
      sagaSteps: [mkStep({ status: 'running', startedAt: '2026-06-25T00:00:00.000Z' })],
    });
    expect(deriveCommissioningStatus(item, NOW)).toBe('InProgress');
  });
});

describe('buildPhases', () => {
  it('carries the real step timing and deadline onto the catalog entry', () => {
    const item = mkItem({
      sagaSteps: [
        mkStep({
          name: 'wait_for_brokkr_live',
          operation: 'Wait for Hydra OS Live',
          status: 'running',
          startedAt: '2026-06-26T00:50:00.000Z',
          deadlineAtMs: NOW + 60_000,
        }),
      ],
    });
    const prep = buildPhases(item, 'InProgress').find((phase) => phase.key === 'commission');
    const wait = prep?.items.find((step) => step.name === 'wait_for_brokkr_live');
    expect(wait).toMatchObject({
      label: 'Wait for Hydra OS Live',
      status: 'running',
      startedAt: '2026-06-26T00:50:00.000Z',
      deadlineAtMs: NOW + 60_000,
    });
  });

  it('appends a step the zone controller ran that the catalog does not list', () => {
    const item = mkItem({
      sagaSteps: [mkStep({ name: 'brand_new_step', operation: 'Brand new', status: 'complete' })],
    });
    const prep = buildPhases(item, 'InProgress').find((phase) => phase.key === 'commission');
    expect(prep?.items.at(-1)).toMatchObject({ name: 'brand_new_step', label: 'Brand new', status: 'complete' });
  });

  it('reads every step as complete once the row is Done', () => {
    const phases = buildPhases(mkItem({ lifecycleQualified: true }), 'Done');
    expect(phases.every((phase) => phase.items.every((step) => step.status === 'complete'))).toBe(true);
  });

  it('paints a phase complete when its plan aged out but a later phase completed a step', () => {
    const item = mkItem({
      sagaSteps: [
        mkStep({ name: 'deploy_os', phase: 'provision', status: 'complete' }),
        mkStep({ name: 'reboot', phase: 'provision', status: 'running' }),
      ],
    });
    const commission = buildPhases(item, 'InProgress').find((phase) => phase.key === 'commission');
    expect(commission?.items.every((step) => step.status === 'complete')).toBe(true);
    expect(commission?.progressSteps).toEqual([{ status: 'complete' }]);
  });

  it('leaves an empty phase pending while the later phase is only running', () => {
    const item = mkItem({
      sagaSteps: [mkStep({ name: 'deploy_os', phase: 'provision', status: 'running' })],
    });
    const commission = buildPhases(item, 'InProgress').find((phase) => phase.key === 'commission');
    expect(commission?.items.every((step) => step.status === 'pending')).toBe(true);
    expect(commission?.progressSteps).toEqual([]);
  });

  it('keeps the real status of a phase that still has its own steps', () => {
    const item = mkItem({
      sagaSteps: [
        mkStep({ name: 'wait_for_brokkr_live', phase: 'commission', status: 'running' }),
        mkStep({ name: 'wipe_disks', phase: 'deprovision', status: 'complete' }),
      ],
    });
    const commission = buildPhases(item, 'InProgress').find((phase) => phase.key === 'commission');
    expect(commission?.items.find((step) => step.name === 'wait_for_brokkr_live')?.status).toBe('running');
  });

  it('never infers the last phase complete from earlier phases', () => {
    const item = mkItem({
      sagaSteps: [mkStep({ name: 'wait_for_brokkr_live', phase: 'commission', status: 'complete' })],
    });
    const deprovision = buildPhases(item, 'InProgress').find((phase) => phase.key === 'deprovision');
    expect(deprovision?.items.every((step) => step.status === 'pending')).toBe(true);
  });
});

describe('compareSortCell', () => {
  it('always sorts empty values last, regardless of direction', () => {
    expect(compareSortCell('bmcMac', 'asc', '', 'AA')).toBe(1);
    expect(compareSortCell('bmcMac', 'desc', '', 'AA')).toBe(1);
    expect(compareSortCell('bmcMac', 'asc', 'AA', '')).toBe(-1);
    expect(compareSortCell('bmcMac', 'asc', '', '')).toBe(0);
  });
  it('orders bmcIp numerically, not lexically', () => {
    expect(compareSortCell('bmcIp', 'asc', '10.0.0.2', '10.0.0.10')).toBeLessThan(0);
    expect(compareSortCell('bmcIp', 'desc', '10.0.0.2', '10.0.0.10')).toBeGreaterThan(0);
  });
  it('falls back to case-insensitive lexical compare for non-IP columns', () => {
    expect(compareSortCell('manufacturer', 'asc', 'acme', 'Dell')).toBeLessThan(0);
    expect(compareSortCell('manufacturer', 'desc', 'acme', 'Dell')).toBeGreaterThan(0);
  });
});

describe('getPhaseStatus / phaseFraction', () => {
  it('getPhaseStatus prioritizes failed > running > all-complete > pending', () => {
    expect(getPhaseStatus([{ status: 'complete' }, { status: 'failed' }, { status: 'running' }])).toBe('failed');
    expect(getPhaseStatus([{ status: 'complete' }, { status: 'running' }])).toBe('running');
    expect(getPhaseStatus([{ status: 'complete' }, { status: 'complete' }])).toBe('complete');
    expect(getPhaseStatus([{ status: 'pending' }, { status: 'complete' }])).toBe('pending');
    expect(getPhaseStatus([])).toBe('pending');
  });
  it('phaseFraction is the completed share, 0 for an empty phase', () => {
    expect(phaseFraction([])).toBe(0);
    expect(phaseFraction([{ status: 'complete' }, { status: 'complete' }, { status: 'pending' }])).toBeCloseTo(2 / 3);
    expect(phaseFraction([{ status: 'complete' }, { status: 'complete' }])).toBe(1);
  });
});

describe('readStored / writeStored', () => {
  const KEY = 'commissioning:creds:zone-1';
  const creds = { root: { bmcUsername: 'root', bmcPassword: 'calvin', bmcMac: '', osIp: '' } };

  afterEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  it('round-trips the credentials through sessionStorage and leaves localStorage untouched', () => {
    writeStored(window.sessionStorage, KEY, creds);

    expect(readStored(window.sessionStorage, KEY, CredentialsByKeySchema, {})).toEqual({
      root: {
        ...creds.root,
        liveOs: 'zone-default',
        internalNamePrefix: 'gpu',
        ipxeBuildTarget: 'inherit',
        purgeTtys: false,
        bootDevice: 'pxe',
      },
    });
    expect(window.localStorage.getItem(KEY)).toBeNull();
    expect(readStored(window.localStorage, KEY, CredentialsByKeySchema, {})).toEqual({});
  });

  it('falls back when the stored value does not parse or is not valid JSON', () => {
    window.sessionStorage.setItem(KEY, JSON.stringify({ root: { bmcUsername: 42 } }));
    expect(readStored(window.sessionStorage, KEY, CredentialsByKeySchema, {})).toEqual({});

    window.sessionStorage.setItem(KEY, '{not json');
    expect(readStored(window.sessionStorage, KEY, CredentialsByKeySchema, {})).toEqual({});
  });

  it('reads the fallback from a missing storage', () => {
    expect(readStored(null, KEY, z.string(), 'none')).toBe('none');
    expect(() => writeStored(null, KEY, 'x')).not.toThrow();
  });
});

describe('partialScanWarning', () => {
  const timedOut = { subnet: '192.168.105.0/24', error: 'Host discovery timed out' };

  it('names each failed subnet with its reason', () => {
    expect(scanFailureLine(timedOut)).toBe('Scan of 192.168.105.0/24 failed: Host discovery timed out');
  });

  it('keeps the count line and adds one line per failed subnet', () => {
    const unreachable = { subnet: '10.9.0.0/24', error: 'scan failed' };

    expect(partialScanWarning({ subnetsTotal: 3, failedSubnets: [timedOut, unreachable] })).toBe(
      [
        'Partial scan: 2 of 3 subnets failed — devices on those subnets are not listed. Rescan to retry.',
        'Scan of 192.168.105.0/24 failed: Host discovery timed out',
        'Scan of 10.9.0.0/24 failed: scan failed',
      ].join('\n'),
    );
  });

  it('reads a warning string stored before the per-subnet record as no partial scan', () => {
    const KEY = 'commissioning:warning:zone-1';
    writeStored(window.localStorage, KEY, 'Partial scan: 1 of 1 subnets failed');

    expect(readStored(window.localStorage, KEY, PartialScanSchema.nullable(), null)).toBeNull();

    writeStored(window.localStorage, KEY, { subnetsTotal: 1, failedSubnets: [timedOut] });

    expect(readStored(window.localStorage, KEY, PartialScanSchema.nullable(), null)).toEqual({
      subnetsTotal: 1,
      failedSubnets: [timedOut],
    });
    window.localStorage.clear();
  });
});

describe('replaceDevicesInSubnets', () => {
  const inA = mkScanned({ bmcMac: 'AA:00:00:00:00:01', bmcIp: '192.168.105.10' });
  const inB = mkScanned({ bmcMac: 'AA:00:00:00:00:02', bmcIp: '10.9.0.10' });
  const foundInA = mkScanned({ bmcMac: 'AA:00:00:00:00:03', bmcIp: '192.168.105.40' });

  it('replaces the rows inside the scanned subnets and keeps every other row', () => {
    expect(replaceDevicesInSubnets([inA, inB], ['192.168.105.0/24'], [foundInA])).toEqual([inB, foundInA]);
  });

  it('drops the rows of a scanned subnet that answered with nothing', () => {
    expect(replaceDevicesInSubnets([inA, inB], ['192.168.105.0/24'], [])).toEqual([inB]);
  });

  it('does not duplicate a device the rescan found again', () => {
    expect(replaceDevicesInSubnets([inA, inB], ['10.9.0.0/24'], [inB])).toEqual([inA, inB]);
  });

  it('keeps a row whose bmc ip is empty', () => {
    const noIp = mkScanned({ bmcMac: 'AA:00:00:00:00:09' });

    expect(replaceDevicesInSubnets([noIp], ['192.168.105.0/24'], [foundInA])).toEqual([noIp, foundInA]);
  });
});

describe('partialScanFromSubnets', () => {
  const done = mkSubnetState({ subnet: '192.168.105.0/24', hostsFound: 6 });

  it('is null when every subnet completed', () => {
    expect(partialScanFromSubnets([done])).toBeNull();
  });

  it('names each failed subnet with the zone controller message', () => {
    const failed = mkSubnetState({
      subnet: '10.9.0.0/24',
      status: 'failed',
      error: { reason: 'discovery_timeout', message: 'Host discovery timed out for 10.9.0.0/24' },
    });

    expect(partialScanFromSubnets([done, failed])).toEqual({
      subnetsTotal: 2,
      failedSubnets: [{ subnet: '10.9.0.0/24', error: 'Host discovery timed out for 10.9.0.0/24' }],
    });
  });

  it('falls back to the registry title when a failed subnet carries no error', () => {
    const failed = mkSubnetState({ subnet: '10.9.0.0/24', status: 'failed' });

    expect(partialScanFromSubnets([failed])?.failedSubnets).toEqual([{ subnet: '10.9.0.0/24', error: 'Scan failed' }]);
  });
});

describe('emptyScanLines', () => {
  const summaryOf = (subnets: ScanSubnetState[]): ScanSummary => ({
    startedAt: '2026-09-22T14:00:00.000Z',
    finishedAt: '2026-09-22T14:00:04.000Z',
    durationMs: 4000,
    subnetsTotal: subnets.length,
    hostsTotal: 0,
    knownDevices: 0,
    newDevices: 0,
    subnets,
  });

  it('has nothing to say before the first scan', () => {
    expect(emptyScanLines(null)).toEqual([]);
  });

  it('says no bmc answered on a subnet without registered or new devices', () => {
    const summary = summaryOf([
      mkSubnetState({ subnet: '192.168.105.0/24', hostsFound: 3, knownDevices: 0, newDevices: 0 }),
    ]);

    expect(emptyScanLines(summary)).toEqual(['No BMC answered on 192.168.105.0/24.']);
  });

  it('counts the hosts that answered when every one is already registered', () => {
    const summary = summaryOf([
      mkSubnetState({ subnet: '192.168.105.0/24', hostsFound: 6, knownDevices: 6, newDevices: 0 }),
    ]);

    expect(emptyScanLines(summary)).toEqual(['6 hosts answered on 192.168.105.0/24 and all 6 are already registered.']);
  });

  it('separates the registered hosts from the ones that answered without a bmc', () => {
    const summary = summaryOf([
      mkSubnetState({ subnet: '192.168.105.0/24', hostsFound: 6, knownDevices: 4, newDevices: 0 }),
    ]);

    expect(emptyScanLines(summary)).toEqual(['6 hosts answered on 192.168.105.0/24 and 4 are already registered.']);
  });

  it('repeats the failure line of a failed subnet and skips a subnet that found devices', () => {
    const summary = summaryOf([
      mkSubnetState({ subnet: '192.168.105.0/24', hostsFound: 6, knownDevices: 4, newDevices: 2 }),
      mkSubnetState({
        subnet: '10.9.0.0/24',
        status: 'failed',
        error: { reason: 'discovery_timeout', message: 'Host discovery timed out for 10.9.0.0/24' },
      }),
      mkSubnetState({ subnet: '10.10.0.0/24', hostsFound: 0, knownDevices: 0, newDevices: 0 }),
    ]);

    expect(emptyScanLines(summary)).toEqual([
      'Scan of 10.9.0.0/24 failed: Host discovery timed out for 10.9.0.0/24',
      'No BMC answered on 10.10.0.0/24.',
    ]);
  });
});

describe('ScanSummarySchema', () => {
  const KEY = 'commissioning:scan-summary:zone-1';
  const summary = {
    startedAt: '2026-09-22T14:00:00.000Z',
    finishedAt: '2026-09-22T14:00:04.000Z',
    durationMs: 4000,
    subnetsTotal: 1,
    hostsTotal: 6,
    knownDevices: 4,
    newDevices: 2,
    subnets: [mkSubnetState({ subnet: '192.168.105.0/24', hostsFound: 6, knownDevices: 4, newDevices: 2 })],
  };

  afterEach(() => window.localStorage.clear());

  it('reads a stored summary back', () => {
    writeStored(window.localStorage, KEY, summary);

    expect(readStored(window.localStorage, KEY, ScanSummarySchema.nullable(), null)).toEqual(summary);
  });

  it('reads a summary without its subnets as absent', () => {
    const { subnets: _subnets, ...withoutSubnets } = summary;
    writeStored(window.localStorage, KEY, withoutSubnets);

    expect(readStored(window.localStorage, KEY, ScanSummarySchema.nullable(), null)).toBeNull();
  });
});

const ZONE_LIVE_OS: ZoneLiveOs = {
  liveOs: 'brokkr-live-light',
  platformDefault: 'brokkr-live',
  options: [
    { slug: 'brokkr-live', name: 'Brokkr Live OS Bundle' },
    { slug: 'brokkr-live-light', name: 'Brokkr Live OS Bundle (Light)' },
  ],
};

describe('liveOsOverride', () => {
  it('sends the chosen live OS', () => {
    expect(liveOsOverride({ ...EMPTY_CREDS, liveOs: 'brokkr-live' })).toBe('brokkr-live');
  });

  it('sends no field for the zone default', () => {
    expect(liveOsOverride(EMPTY_CREDS)).toBeUndefined();
  });
});

describe('ipxeTargetOverride', () => {
  it('sends the chosen iPXE target', () => {
    expect(ipxeTargetOverride({ ...EMPTY_CREDS, ipxeBuildTarget: 'SNP' })).toBe('SNP');
  });

  it('sends no field when the device inherits the prefix target', () => {
    expect(ipxeTargetOverride(EMPTY_CREDS)).toBeUndefined();
  });
});

describe('liveOsLabel', () => {
  it('names the zone default after the live OS it resolves to', () => {
    expect(liveOsLabel('zone-default', ZONE_LIVE_OS)).toBe('Zone default (Brokkr Live OS Bundle (Light))');
    expect(liveOsLabel('zone-default', { ...ZONE_LIVE_OS, liveOs: null })).toBe('Zone default (Brokkr Live OS Bundle)');
    expect(liveOsLabel('zone-default', null)).toBe('Zone default');
  });

  it('names a live OS by its layer name, or by its slug before the options load', () => {
    expect(liveOsLabel('brokkr-live', ZONE_LIVE_OS)).toBe('Brokkr Live OS Bundle');
    expect(liveOsLabel('brokkr-live', null)).toBe('brokkr-live');
  });

  it('lists the zone default first, then the catalog options', () => {
    expect(liveOsChoices(ZONE_LIVE_OS)).toEqual(['zone-default', 'brokkr-live', 'brokkr-live-light']);
    expect(liveOsChoices(null)).toEqual(['zone-default', 'brokkr-live', 'brokkr-live-light']);
  });
});

describe('stored credentials', () => {
  it('reads an entry saved without a known live OS as the zone default', () => {
    const { liveOs: _liveOs, ...savedBeforeLiveOs } = EMPTY_CREDS;

    expect(DeviceCredentialsSchema.parse(savedBeforeLiveOs).liveOs).toBe('zone-default');
    expect(DeviceCredentialsSchema.parse({ ...EMPTY_CREDS, liveOs: 'light' }).liveOs).toBe('zone-default');
  });

  it('reads an entry saved before the boot options as inherit, network boot, serial console on', () => {
    const { ipxeBuildTarget: _target, purgeTtys: _purge, bootDevice: _boot, ...savedBeforeBootOptions } = EMPTY_CREDS;

    expect(DeviceCredentialsSchema.parse(savedBeforeBootOptions)).toMatchObject({
      ipxeBuildTarget: 'inherit',
      purgeTtys: false,
      bootDevice: 'pxe',
    });
  });
});

describe('commissionPayload', () => {
  const scanned: ScannedDevice = {
    id: null,
    bmcMac: '52:54:00:BC:00:05',
    bmcIp: '192.168.105.14',
    nicMac: '52:54:00:DA:00:05',
    nicIp: '192.168.200.14',
    hasIpmi: true,
    hasRedfish: true,
    serial: 'sim-disc-1',
    boardSerial: '',
    chassisSerial: '',
    manufacturer: 'QEMU',
    enriched: true,
    enrichmentRead: 'ok',
    commissioningStatus: 'Detected',
  };

  it('passes the strict contract the admin api enforces', () => {
    const payload = commissionPayload(scanned, { ...EMPTY_CREDS, bmcUsername: 'admin', bmcPassword: 'admin' });
    expect(CommissioningDeviceInputSchema.strict().safeParse(payload).success).toBe(true);
  });

  it('builds the retry payload from a progress row with the same fields as commission', () => {
    const payload = commissionPayload(
      { bmcMac: '52:54:00:BC:00:05', bmcIp: '192.168.105.14', nicMac: null, nicIp: null, serial: null },
      { ...EMPTY_CREDS, bmcUsername: 'admin', bmcPassword: 'admin', internalNamePrefix: 'gpu' },
    );
    expect(CommissioningDeviceInputSchema.strict().safeParse(payload).success).toBe(true);
    expect(payload).toMatchObject({ internalNamePrefix: 'gpu', nicMac: undefined, serial: undefined });
  });

  it('prefers the typed bmc mac and drops empty scan fields', () => {
    const payload = commissionPayload(
      { ...scanned, bmcMac: '', nicMac: '', serial: '' },
      { ...EMPTY_CREDS, bmcMac: 'AA:BB:CC:DD:EE:FF' },
    );
    expect(payload).toMatchObject({ bmcMac: 'AA:BB:CC:DD:EE:FF', nicMac: undefined, serial: undefined });
  });
});
