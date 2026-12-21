import { RESULT_JOB_NAME, type ResultJobName } from './result-job-names.js';
import type { CoreSagaName } from './saga-names.js';

export const UNCORRELATED_RESULT_KINDS = [RESULT_JOB_NAME.DEVICE_HEALTH] as const;

export const UNCORRELATED_SAGA_NAMES = [
  'device_health_check',
  'inventory_collection',
  'secret_reveal',
] as const satisfies readonly CoreSagaName[];

const SAGA_RESULT_KINDS: ReadonlySet<ResultJobName> = new Set<ResultJobName>([
  RESULT_JOB_NAME.JOB_RESULT,
  RESULT_JOB_NAME.JOB_COMPLETED,
]);
const UNCORRELATED_KIND_SET: ReadonlySet<ResultJobName> = new Set<ResultJobName>(UNCORRELATED_RESULT_KINDS);
const UNCORRELATED_SAGA_SET: ReadonlySet<string> = new Set(UNCORRELATED_SAGA_NAMES);

export interface ResultExemptionInput {
  resultKind: ResultJobName;
  sagaName?: string | null;
}

export function isUncorrelatedByDesign(input: ResultExemptionInput): boolean {
  if (UNCORRELATED_KIND_SET.has(input.resultKind)) return true;
  if (!SAGA_RESULT_KINDS.has(input.resultKind)) return false;
  return input.sagaName != null && UNCORRELATED_SAGA_SET.has(input.sagaName);
}
