// Proves that one resolver reads the three TEE signals and that the request gate follows the GPU eligibility rule.
import { BadRequestException } from '@nestjs/common';
import { type Gpu, GpuVendor, TeeCapability } from '@repo/database';
import { ServerSpecHelper, type ServerSpecsInput } from '@repo/device-domain';
import { describe, expect, it } from 'vitest';
import {
  type ConfidentialComputeIntent,
  requestedTeeIntent,
  type TeeIntentSignals,
  validateTeeRequest,
} from '../tee-intent';

const NOW = new Date('2026-10-01T00:00:00Z');
const REFUSAL = 'TEE is not supported on this device';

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

function device(gpuModel: string | null, teeCapable: TeeCapability | null): ServerSpecsInput {
  return { gpus: gpuModel ? [gpu(gpuModel)] : [], server: teeCapable ? { teeCapable } : null };
}

function refusal(run: () => void): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof BadRequestException ? error.message : 'unexpected error';
  }
}

const VANILLA = 'ubuntu-noble-vanilla';

const INTENTS: { name: string; signals: TeeIntentSignals; intent: ConfidentialComputeIntent }[] = [
  { name: 'the tee flag', signals: { tee: true, operatingSystemSlug: VANILLA, customizations: null }, intent: 'teeOn' },
  {
    name: 'the ipxe-custom-tee slug with tee false',
    signals: { tee: false, operatingSystemSlug: 'ipxe-custom-tee', customizations: null },
    intent: 'teeOn',
  },
  {
    name: 'the ipxe-custom-tee slug with tee unset',
    signals: { tee: undefined, operatingSystemSlug: 'ipxe-custom-tee', customizations: undefined },
    intent: 'teeOn',
  },
  {
    name: 'a tee base variant with tee false',
    signals: { tee: false, operatingSystemSlug: 'ubuntu-noble-tee', customizations: null },
    intent: 'teeOn',
  },
  {
    name: 'the tee-setup layer with tee false',
    signals: { tee: false, operatingSystemSlug: VANILLA, customizations: ['tee-setup'] },
    intent: 'teeOn',
  },
  {
    name: 'the tee-setup layer among other layers',
    signals: { tee: false, operatingSystemSlug: VANILLA, customizations: ['gpu-driver', 'tee-setup'] },
    intent: 'teeOn',
  },
  {
    name: 'all three signals',
    signals: { tee: true, operatingSystemSlug: 'ubuntu-noble-tee', customizations: ['tee-setup'] },
    intent: 'teeOn',
  },
  {
    name: 'a vanilla base with tee false',
    signals: { tee: false, operatingSystemSlug: VANILLA, customizations: null },
    intent: 'unspecified',
  },
  {
    name: 'a vanilla base with tee unset',
    signals: { tee: undefined, operatingSystemSlug: VANILLA, customizations: undefined },
    intent: 'unspecified',
  },
  {
    name: 'a vanilla base with customizations unset',
    signals: { tee: false, operatingSystemSlug: VANILLA, customizations: undefined },
    intent: 'unspecified',
  },
  {
    name: 'ipxe-custom with customizations unset',
    signals: { tee: false, operatingSystemSlug: 'ipxe-custom', customizations: undefined },
    intent: 'unspecified',
  },
  {
    name: 'ipxe-custom with empty customizations',
    signals: { tee: false, operatingSystemSlug: 'ipxe-custom', customizations: [] },
    intent: 'unspecified',
  },
  {
    name: 'ipxe-custom with null customizations',
    signals: { tee: false, operatingSystemSlug: 'ipxe-custom', customizations: null },
    intent: 'unspecified',
  },
  {
    name: 'an hpc variant with tee unset',
    signals: { tee: undefined, operatingSystemSlug: 'ubuntu-noble-hpc', customizations: [] },
    intent: 'unspecified',
  },
  {
    name: 'layers other than tee-setup',
    signals: { tee: false, operatingSystemSlug: VANILLA, customizations: ['gpu-driver', 'cuda-toolkit'] },
    intent: 'unspecified',
  },
  {
    name: 'a two-part slug with tee null',
    signals: { tee: null, operatingSystemSlug: 'ubuntu-22', customizations: undefined },
    intent: 'unspecified',
  },
  {
    name: 'a missing slug',
    signals: { tee: false, operatingSystemSlug: null, customizations: null },
    intent: 'unspecified',
  },
  {
    name: 'an undefined slug',
    signals: { tee: undefined, operatingSystemSlug: undefined, customizations: undefined },
    intent: 'unspecified',
  },
];

const ELIGIBILITY: { gpuModel: string | null; teeCapable: TeeCapability | null; eligible: boolean }[] = [
  { gpuModel: null, teeCapable: TeeCapability.TRUE, eligible: true },
  { gpuModel: null, teeCapable: TeeCapability.PATCH, eligible: false },
  { gpuModel: null, teeCapable: TeeCapability.FALSE, eligible: false },
  { gpuModel: null, teeCapable: TeeCapability.UNVERIFIED, eligible: false },
  { gpuModel: null, teeCapable: null, eligible: false },
  { gpuModel: 'NVIDIA H100 80GB HBM3', teeCapable: TeeCapability.TRUE, eligible: true },
  { gpuModel: 'NVIDIA H100 80GB HBM3', teeCapable: TeeCapability.PATCH, eligible: false },
  { gpuModel: 'NVIDIA H100 80GB HBM3', teeCapable: null, eligible: false },
  { gpuModel: 'NVIDIA H200', teeCapable: TeeCapability.TRUE, eligible: true },
  { gpuModel: 'NVIDIA B200', teeCapable: TeeCapability.TRUE, eligible: true },
  { gpuModel: 'NVIDIA B300', teeCapable: TeeCapability.TRUE, eligible: true },
  { gpuModel: 'NVIDIA RTX PRO 6000 Blackwell Server Edition', teeCapable: TeeCapability.TRUE, eligible: true },
  { gpuModel: 'NVIDIA RTX PRO 6000 Blackwell Workstation Edition', teeCapable: TeeCapability.TRUE, eligible: false },
  { gpuModel: 'NVIDIA A100', teeCapable: TeeCapability.TRUE, eligible: false },
  { gpuModel: 'NVIDIA GH200', teeCapable: TeeCapability.TRUE, eligible: false },
  { gpuModel: 'NVIDIA GB200', teeCapable: TeeCapability.TRUE, eligible: false },
  { gpuModel: 'NVIDIA GB300', teeCapable: TeeCapability.TRUE, eligible: false },
];

const TEE_ON_REQUESTS = INTENTS.filter(({ intent }) => intent === 'teeOn');
const OTHER_REQUESTS = INTENTS.filter(({ intent }) => intent === 'unspecified');

describe('requestedTeeIntent', () => {
  it.each(INTENTS)('resolves $name to $intent', ({ signals, intent }) => {
    expect(requestedTeeIntent(signals)).toBe(intent);
  });
});

describe('validateTeeRequest', () => {
  it.each(ELIGIBILITY)(
    'refuses a tee request on gpu $gpuModel with teeCapable $teeCapable exactly when the device is not eligible',
    ({ gpuModel, teeCapable, eligible }) => {
      const target = device(gpuModel, teeCapable);

      expect(ServerSpecHelper.isTeeCapable(target)).toBe(eligible);
      for (const { signals } of TEE_ON_REQUESTS) {
        expect(refusal(() => validateTeeRequest(signals, target))).toBe(eligible ? null : REFUSAL);
      }
    },
  );

  it.each(ELIGIBILITY)(
    'never refuses a request without a tee signal on gpu $gpuModel with teeCapable $teeCapable',
    ({ gpuModel, teeCapable }) => {
      const target = device(gpuModel, teeCapable);

      for (const { signals } of OTHER_REQUESTS) {
        expect(refusal(() => validateTeeRequest(signals, target))).toBeNull();
      }
    },
  );

  it('decides on the first gpu, the one the hardware summary reports', () => {
    const mixed: ServerSpecsInput = {
      gpus: [gpu('NVIDIA A100'), gpu('NVIDIA H100 80GB HBM3')],
      server: { teeCapable: TeeCapability.TRUE },
    };

    expect(refusal(() => validateTeeRequest(TEE_ON_REQUESTS[0].signals, mixed))).toBe(REFUSAL);
  });

  it('refuses with a 400', () => {
    expect(() => validateTeeRequest(TEE_ON_REQUESTS[0].signals, device('NVIDIA A100', TeeCapability.TRUE))).toThrow(
      BadRequestException,
    );
  });
});
