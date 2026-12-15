import { z } from 'zod';

export const GpuQuantitySchema = z.enum(['1-10', '11-100', '100+']).describe('Quantity range of GPUs requested');
export type GpuQuantity = z.infer<typeof GpuQuantitySchema>;

// Same values as the agent protocol's GPUVAL_PROFILES and GPUVAL_TIERS, copied so browser bundles skip the protocol.
export const GPU_VALIDATION_PROFILES = ['quick', 'standard', 'full'] as const;
export const GpuValidationProfileSchema = z
  .enum(GPU_VALIDATION_PROFILES)
  .describe('gpuval profile: quick runs health and primitives, standard adds burn-in, full adds inference');
export type GpuValidationProfile = z.infer<typeof GpuValidationProfileSchema>;

export const GPU_VALIDATION_TIERS = ['health', 'primitives', 'burnin', 'inference'] as const;
export const GpuValidationTierSchema = z.enum(GPU_VALIDATION_TIERS).describe('gpuval test tier');
export type GpuValidationTier = z.infer<typeof GpuValidationTierSchema>;

// The gpuval release the device runs; each suite release moves this pin and the gpuval_runner_tag default of bridge-services.hcl.
export const GPUVAL_RUNNER_TAG = '1.0.2';

export const GPU_TYPE_VALUES = [
  '3070',
  '3080',
  '3090',
  '4090',
  '5090',
  'a10',
  'a100',
  'a40',
  'a4000',
  'a4500',
  'a5000',
  'a6000',
  'b200',
  'b300',
  'cpu',
  'gb200',
  'gb300',
  'gh200',
  'h100',
  'h200',
  'l40',
  'l40s',
  'mi100',
  'mi200',
  'mi250',
  'mi300',
  'mi300x',
  'p100',
  'rtx6000',
  't4',
  'v100',
  'vera-rubin',
  'virtual machine',
] as const;

export const GpuTypeSchema = z.enum(GPU_TYPE_VALUES).describe('GPU hardware model or compute type');
export type GpuType = z.infer<typeof GpuTypeSchema>;
