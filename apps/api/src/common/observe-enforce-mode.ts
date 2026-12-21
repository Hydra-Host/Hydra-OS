import { z } from 'zod';

export const OBSERVE_ENFORCE_MODES = ['observe', 'enforce'] as const;
export type ObserveEnforceMode = (typeof OBSERVE_ENFORCE_MODES)[number];

const ObserveEnforceModeSchema = z.enum(OBSERVE_ENFORCE_MODES);

export function parseObserveEnforceMode(envName: string, raw: string | undefined): ObserveEnforceMode {
  const value = raw?.trim() ?? '';
  if (value === '') return 'observe';
  const parsed = ObserveEnforceModeSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`${envName} must be one of ${OBSERVE_ENFORCE_MODES.join(', ')}`);
  }
  return parsed.data;
}
