import { type Gpu, GpuVendor, TeeCapability } from '@repo/database';
import { isTeeEligible } from '@repo/layers';
import { describe, expect, it } from 'vitest';
import { ServerSpecHelper, type ServerSpecsInput } from '../server-spec.helper';
import { resolveTeeBelief, type TeeBelief, type TeeBeliefColumns } from '../tee-belief';

const NOW = new Date('2026-10-01T00:00:00Z');
const OBSERVED_AT = new Date('2026-09-28T10:00:00Z');

function gpu(model: string): Gpu {
  return {
    id: `gpu-${model}`,
    index: 0,
    model,
    vendor: GpuVendor.NVIDIA,
    uuid: null,
    vbiosVersion: null,
    serial: null,
    pciBusId: null,
    memoryTotalMb: null,
    eccEnabled: null,
    pcieLinkGen: null,
    pcieLinkWidth: null,
    powerLimitW: null,
    powerLimitMaxW: null,
    driverVersion: null,
    computeCapability: null,
    architecture: null,
    migMode: null,
    migProfile: null,
    ccMode: null,
    deviceId: 'device-1',
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const BELIEFS: { name: string; server: TeeBeliefColumns | null; belief: TeeBelief }[] = [
  {
    name: 'an observed enable',
    server: { teeEnabled: true, teeEnabledObservedAt: OBSERVED_AT },
    belief: { source: 'observed', enabled: true, observedAt: OBSERVED_AT },
  },
  {
    name: 'an observed disable',
    server: { teeEnabled: false, teeEnabledObservedAt: OBSERVED_AT },
    belief: { source: 'observed', enabled: false, observedAt: OBSERVED_AT },
  },
  {
    name: 'a legacy true without an observation',
    server: { teeEnabled: true, teeEnabledObservedAt: null },
    belief: { source: 'legacy', enabled: true, observedAt: null },
  },
  {
    name: 'a legacy false without an observation',
    server: { teeEnabled: false, teeEnabledObservedAt: null },
    belief: { source: 'legacy', enabled: false, observedAt: null },
  },
  {
    name: 'a row that predates the observedAt column',
    server: { teeEnabled: true },
    belief: { source: 'legacy', enabled: true, observedAt: null },
  },
  {
    name: 'a missing Server row',
    server: null,
    belief: { source: 'legacy', enabled: false, observedAt: null },
  },
];

const ELIGIBILITY: { gpuModel: string | null; teeCapable: TeeCapability | null; eligible: boolean }[] = [
  { gpuModel: null, teeCapable: TeeCapability.TRUE, eligible: true },
  { gpuModel: null, teeCapable: TeeCapability.PATCH, eligible: false },
  { gpuModel: null, teeCapable: null, eligible: false },
  { gpuModel: 'NVIDIA H100 80GB HBM3', teeCapable: TeeCapability.TRUE, eligible: true },
  { gpuModel: 'NVIDIA H100 80GB HBM3', teeCapable: TeeCapability.UNVERIFIED, eligible: false },
  { gpuModel: 'NVIDIA B300', teeCapable: TeeCapability.TRUE, eligible: true },
  { gpuModel: 'NVIDIA RTX PRO 6000 Blackwell Workstation Edition', teeCapable: TeeCapability.TRUE, eligible: false },
  { gpuModel: 'NVIDIA A100', teeCapable: TeeCapability.TRUE, eligible: false },
  { gpuModel: 'NVIDIA GB300', teeCapable: TeeCapability.TRUE, eligible: false },
];

describe('resolveTeeBelief', () => {
  it.each(BELIEFS)('resolves $name', ({ server, belief }) => {
    expect(resolveTeeBelief(server)).toEqual(belief);
  });

  it.each(BELIEFS)('keeps the teeEnabled projection unchanged for $name', ({ server }) => {
    const input: ServerSpecsInput = { server };

    expect(ServerSpecHelper.teeEnabled(input)).toBe(server?.teeEnabled ?? false);
  });
});

describe('ServerSpecHelper.isTeeCapable', () => {
  it.each(ELIGIBILITY)(
    'is $eligible for $gpuModel with teeCapable $teeCapable',
    ({ gpuModel, teeCapable, eligible }) => {
      const input: ServerSpecsInput = { gpus: gpuModel ? [gpu(gpuModel)] : [], server: { teeCapable } };

      expect(ServerSpecHelper.isTeeCapable(input)).toBe(eligible);
      expect(isTeeEligible(gpuModel, teeCapable)).toBe(eligible);
    },
  );
});
