import { TeeCapability } from '@repo/database';
import { describe, expect, it } from 'vitest';
import { hardwareEligibleLayerSlugs, isTeeEligible } from '../device-layer-rules.utils';

describe('hardwareEligibleLayerSlugs', () => {
  describe('guard rails', () => {
    it('returns only rke2 when gpuModel is unrecognized — orchestrators are not GPU-keyed', () => {
      expect(hardwareEligibleLayerSlugs('Some Random GPU', false)).toEqual(['rke2-1.36']);
    });
  });

  describe('CPU-only (gpuModel is null)', () => {
    it('returns mellanox-ofed, docker and rke2 — nvidia-container-toolkit is excluded', () => {
      expect(hardwareEligibleLayerSlugs(null, false)).toEqual(['mellanox-ofed', 'docker', 'rke2-1.36']);
    });

    it('adds tee-setup when teeCapable=true (CPU-only Intel TDX host)', () => {
      expect(hardwareEligibleLayerSlugs(null, true)).toEqual(['mellanox-ofed', 'docker', 'tee-setup', 'rke2-1.36']);
    });
  });

  describe('Intel Gaudi', () => {
    it('returns the Gaudi driver layer, mellanox-ofed, docker and rke2 — nothing of the NVIDIA stack', () => {
      expect(hardwareEligibleLayerSlugs('Intel Gaudi2', false)).toEqual([
        'gaudi-driver-1.24',
        'mellanox-ofed',
        'docker',
        'rke2-1.36',
      ]);
    });

    it('offers no tee-setup: Gaudi is not a TEE-capable GPU model', () => {
      expect(hardwareEligibleLayerSlugs('Intel Gaudi2', true)).not.toContain('tee-setup');
    });
  });

  describe('Blackwell B300', () => {
    it('returns 580/595 + 13.0/13.1 + pytorch-cu130 + misc', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA B300', false);
      expect(slugs).toEqual([
        'nvidia-driver-580',
        'nvidia-driver-595',
        'cuda-13.0',
        'cuda-13.1',
        'pytorch-cu130',
        'mellanox-ofed',
        'nvidia-container-toolkit',
        'docker',
        'rke2-1.36',
      ]);
    });

    it('matches GB300 (B300 substring check)', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA GB300', false);
      expect(slugs).toContain('nvidia-driver-580');
      expect(slugs).not.toContain('nvidia-driver-535');
    });
  });

  describe('Blackwell B200', () => {
    it('returns 580/595 + 12.6/13.0/13.1 + pytorch cu126/cu130 + misc', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA B200', false);
      expect(slugs).toEqual([
        'nvidia-driver-580',
        'nvidia-driver-595',
        'cuda-12.6',
        'cuda-13.0',
        'cuda-13.1',
        'pytorch-cu126',
        'pytorch-cu130',
        'mellanox-ofed',
        'nvidia-container-toolkit',
        'docker',
        'rke2-1.36',
      ]);
    });

    it('matches GB200 (B200 substring check)', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA GB200', false);
      expect(slugs).toContain('cuda-12.6');
      expect(slugs).not.toContain('cuda-12.2');
    });
  });

  describe('RTX PRO 6000 Blackwell', () => {
    it('returns 580/595 + 13.0/13.1 + pytorch-cu130 + misc', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA RTX PRO 6000 Blackwell Server Edition', false);
      expect(slugs).toEqual([
        'nvidia-driver-580',
        'nvidia-driver-595',
        'cuda-13.0',
        'cuda-13.1',
        'pytorch-cu130',
        'mellanox-ofed',
        'nvidia-container-toolkit',
        'docker',
        'rke2-1.36',
      ]);
    });
  });

  describe('Universal GPUs', () => {
    it.each([
      ['NVIDIA H100'],
      ['NVIDIA H200'],
      ['NVIDIA GH200'],
      ['NVIDIA A100'],
      ['NVIDIA A30'],
      ['NVIDIA L40S'],
      ['NVIDIA RTX 6000 Ada'],
      ['NVIDIA RTX A6000'],
      ['NVIDIA GeForce RTX 3090'],
      ['NVIDIA GeForce RTX 4090'],
      ['NVIDIA GeForce RTX 5090'],
      ['NVIDIA Quadro RTX 8000'],
    ])('returns all drivers + all CUDA + all PyTorch + misc for %s', (gpu) => {
      const slugs = hardwareEligibleLayerSlugs(gpu, false);
      expect(slugs).toEqual([
        'nvidia-driver-535',
        'nvidia-driver-580',
        'nvidia-driver-595',
        'cuda-11.8',
        'cuda-12.1',
        'cuda-12.2',
        'cuda-12.4',
        'cuda-12.6',
        'cuda-12.8',
        'cuda-13.0',
        'cuda-13.1',
        'cuda-13.2',
        'pytorch-cu118',
        'pytorch-cu121',
        'pytorch-cu124',
        'pytorch-cu126',
        'pytorch-cu128',
        'pytorch-cu130',
        'mellanox-ofed',
        'nvidia-container-toolkit',
        'docker',
        'rke2-1.36',
      ]);
    });
  });

  describe('TEE setup', () => {
    it('adds tee-setup for H100 + teeEnabled=true', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA H100', true);
      expect(slugs).toContain('tee-setup');
    });

    it('does not add tee-setup when teeEnabled=false', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA H100', false);
      expect(slugs).not.toContain('tee-setup');
    });

    it.each([['NVIDIA H200'], ['NVIDIA B200'], ['NVIDIA B300']])('adds tee-setup for plain %s', (gpu) => {
      const slugs = hardwareEligibleLayerSlugs(gpu, true);
      expect(slugs).toContain('tee-setup');
    });

    it('does not add tee-setup for Grace-Hopper GH200 (word boundary rejects gh200)', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA GH200', true);
      expect(slugs).not.toContain('tee-setup');
    });

    it('does not add tee-setup for Grace-Blackwell GB200', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA GB200', true);
      expect(slugs).not.toContain('tee-setup');
    });

    it('does not add tee-setup for Grace-Blackwell GB300', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA GB300', true);
      expect(slugs).not.toContain('tee-setup');
    });

    it('adds tee-setup for RTX PRO 6000 Blackwell Server Edition', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA RTX PRO 6000 Blackwell Server Edition', true);
      expect(slugs).toContain('tee-setup');
    });

    it('does not add tee-setup for the workstation variant of RTX PRO 6000 Blackwell', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA RTX PRO 6000 Blackwell Workstation Edition', true);
      expect(slugs).not.toContain('tee-setup');
    });

    it('does not add tee-setup for A100 (not a TEE-capable GPU)', () => {
      const slugs = hardwareEligibleLayerSlugs('NVIDIA A100', true);
      expect(slugs).not.toContain('tee-setup');
    });

    it('does not add tee-setup for a GPU-less host when teeCapable=false', () => {
      const slugs = hardwareEligibleLayerSlugs(null, false);
      expect(slugs).not.toContain('tee-setup');
    });
  });
});

const TEE_ELIGIBILITY: { gpuModel: string | null; teeCapable: TeeCapability | null | undefined; eligible: boolean }[] =
  [
    { gpuModel: null, teeCapable: TeeCapability.TRUE, eligible: true },
    { gpuModel: null, teeCapable: TeeCapability.PATCH, eligible: false },
    { gpuModel: null, teeCapable: TeeCapability.FALSE, eligible: false },
    { gpuModel: null, teeCapable: TeeCapability.UNVERIFIED, eligible: false },
    { gpuModel: null, teeCapable: null, eligible: false },
    { gpuModel: null, teeCapable: undefined, eligible: false },
    { gpuModel: 'NVIDIA H100 80GB HBM3', teeCapable: TeeCapability.TRUE, eligible: true },
    { gpuModel: 'NVIDIA H100 80GB HBM3', teeCapable: TeeCapability.PATCH, eligible: false },
    { gpuModel: 'NVIDIA H100 80GB HBM3', teeCapable: TeeCapability.UNVERIFIED, eligible: false },
    { gpuModel: 'NVIDIA H200', teeCapable: TeeCapability.TRUE, eligible: true },
    { gpuModel: 'NVIDIA B200', teeCapable: TeeCapability.TRUE, eligible: true },
    { gpuModel: 'NVIDIA B300', teeCapable: TeeCapability.TRUE, eligible: true },
    { gpuModel: 'NVIDIA RTX PRO 6000 Blackwell Server Edition', teeCapable: TeeCapability.TRUE, eligible: true },
    { gpuModel: 'NVIDIA RTX PRO 6000 Blackwell Workstation Edition', teeCapable: TeeCapability.TRUE, eligible: false },
    { gpuModel: 'NVIDIA GH200', teeCapable: TeeCapability.TRUE, eligible: false },
    { gpuModel: 'NVIDIA GB200', teeCapable: TeeCapability.TRUE, eligible: false },
    { gpuModel: 'NVIDIA GB300', teeCapable: TeeCapability.TRUE, eligible: false },
    { gpuModel: 'NVIDIA A100', teeCapable: TeeCapability.TRUE, eligible: false },
    { gpuModel: 'Intel Gaudi2', teeCapable: TeeCapability.TRUE, eligible: false },
  ];

describe('isTeeEligible', () => {
  it.each(TEE_ELIGIBILITY)(
    'is $eligible for $gpuModel with teeCapable $teeCapable',
    ({ gpuModel, teeCapable, eligible }) => {
      expect(isTeeEligible(gpuModel, teeCapable)).toBe(eligible);
    },
  );

  it.each(TEE_ELIGIBILITY)(
    'offers tee-setup through hardwareEligibleLayerSlugs exactly when $gpuModel with $teeCapable is eligible',
    ({ gpuModel, teeCapable, eligible }) => {
      expect(hardwareEligibleLayerSlugs(gpuModel, teeCapable === TeeCapability.TRUE).includes('tee-setup')).toBe(
        eligible,
      );
    },
  );
});
