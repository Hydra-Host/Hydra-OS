import {
  GpuValidationProfileSchema,
  GpuValidationTierSchema,
  type GpuValidationProfile,
  type GpuValidationTier,
} from '@repo/api-client';

const PROFILE_LABELS: Record<GpuValidationProfile, string> = {
  quick: 'Quick — health and primitives (about 20 minutes)',
  standard: 'Standard — adds burn-in (about 1.5 hours)',
  full: 'Full — adds inference throughput (several hours)',
};

const TIER_LABELS: Record<GpuValidationTier, string> = {
  health: 'Health',
  primitives: 'Primitives',
  burnin: 'Burn-in',
  inference: 'Inference',
};

export const GPU_VALIDATION_PROFILE_OPTIONS = GpuValidationProfileSchema.options.map((value) => ({
  value,
  label: PROFILE_LABELS[value],
}));

export const GPU_VALIDATION_TIER_OPTIONS = GpuValidationTierSchema.options.map((value) => ({
  value,
  label: TIER_LABELS[value],
}));

export const GPU_VALIDATION_INVENTORY_ONLY = 'GPU validation can only run while the device is in inventory.';
