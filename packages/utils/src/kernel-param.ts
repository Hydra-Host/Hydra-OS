import { echoForLog } from './sanitize-for-log';

// one kernel command line word: no whitespace, quotes or ipxe `${}` expansion
export const KERNEL_PARAM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*(=[A-Za-z0-9_.,:=/+-]*)?$/;

export const KERNEL_PARAM_MAX_LENGTH = 128;

export const KERNEL_PARAMS_MAX_COUNT = 16;

export const KERNEL_PARAM_MESSAGE =
  'A kernel parameter is a name of letters, digits and _ . - that can be followed by = and a value of letters, digits and _ . - , : = / +';

export function isKernelParam(value: unknown): value is string {
  return typeof value === 'string' && value.length <= KERNEL_PARAM_MAX_LENGTH && KERNEL_PARAM_PATTERN.test(value);
}

export function assertKernelParam(value: unknown): string {
  if (!isKernelParam(value)) {
    throw new Error(`kernel parameter ${echoForLog(value)} is outside the allowed pattern`);
  }
  return value;
}
