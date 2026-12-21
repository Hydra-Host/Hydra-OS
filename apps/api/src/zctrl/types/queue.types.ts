import { isPluginSagaName, type PluginSagaName } from '@hydrahost/plugin-sdk';
import {
  CORE_SAGA_NAMES,
  RESULT_JOB_NAME,
  ZCTRL_TIMESTAMP_UNIT,
  type CoreSagaName,
  type JobResultEnvelope,
  type ResultJobName,
  type TeeConfigStepResult,
} from '@repo/hub-zctrl-protocol';
import { z } from 'zod';

export { GPU_VALIDATION_RESULT_STEP } from '@repo/zctrl-agent-protocol';
export { RESULT_JOB_NAME, type ResultJobName };

export type SagaName = CoreSagaName;

export type ZctrlSagaName = SagaName | PluginSagaName;

export const sagaNameSchema = z.enum(CORE_SAGA_NAMES);

export const pluginSagaNameSchema = z.custom<PluginSagaName>(
  (value) => typeof value === 'string' && isPluginSagaName(value),
  { message: 'Expected a plugin saga name matching plugin:<plugin id>:<saga name>' },
);

export const JOB_NAME = {
  SAGA_RUN: 'saga.run',
} as const;

const resultJobNames: ReadonlySet<string> = new Set(Object.values(RESULT_JOB_NAME));

export function isResultJobName(name: string): name is ResultJobName {
  return resultJobNames.has(name);
}

/** Zone controllers stamp results with `Date.now() / 1000` — epoch SECONDS, carried over from the Python
 *  zone controller's `time.time()`. `new Date()` takes milliseconds, so the unit must be converted here. */
export function zctrlTimestampToDate(seconds: number): Date {
  return new Date(seconds * 1000);
}

export const sagaJobDataSchema = z.object({
  plan_id: z.string(),
  saga_name: z.union([sagaNameSchema, pluginSagaNameSchema]),
  payload: z.record(z.unknown()),
  device_id: z.string(),
});

export type SagaJobData = z.infer<typeof sagaJobDataSchema>;

export const offloadedResultBlobSchema = z.object({
  result: z.record(z.unknown()),
});

const jobBlockedResultSchema = z.object({
  holder_saga_name: z.string().nullable().optional().describe('Saga holding the device lock the blocked job waits on'),
});

export function jobBlockedDetail(result: JobResultEnvelope['result']): string {
  const parsed = jobBlockedResultSchema.safeParse(result ?? {});
  const holder = parsed.success ? parsed.data.holder_saga_name : null;
  return holder ? `waiting for device lock held by ${holder}` : 'waiting for device lock';
}

export const jobCompletedDataSchema = z.object({
  plan_id: z.string(),
  device_id: z.string(),
  zone_prefix: z.string(),
  saga_name: z.string(),
  status: z.string(),
  duration_seconds: z.number().nullable().optional(),
  error: z.object({ message: z.string() }).nullable().optional(),
  metadata: z.record(z.unknown()).nullable().optional(),
  timestamp: z.number().describe(ZCTRL_TIMESTAMP_UNIT),
});

export type JobCompletedData = z.infer<typeof jobCompletedDataSchema>;

export const deviceHealthDataSchema = z.object({
  job_id: z.string(),
  device_id: z.string(),
  zone_prefix: z.string(),
  primary_reachable: z.boolean().nullable().optional(),
  bmc_icmp_reachable: z.boolean().nullable().optional(),
  bmc_ipmi_reachable: z.boolean().nullable().optional(),
  bmc_redfish_reachable: z.boolean().nullable().optional(),
  bmc_creds_valid: z.boolean().nullable().optional(),
  powered_on: z.boolean().nullable().optional(),
  brokkr_live_running: z.boolean().nullable().optional(),
  pxe_link_clean: z.boolean().nullable().optional(),
});

export const phoneHomeDataSchema = z.object({
  device_id: z.string(),
  zone_prefix: z.string(),
  boot_id: z.string(),
  timestamp: z.number().describe(ZCTRL_TIMESTAMP_UNIT),
});

export const testRunStepResultSchema = z.object({
  test_run_id: z.string(),
  test_passed: z.boolean(),
  data: z.record(z.unknown()),
});

// only a verified state is an observation: an unverified enable or a bare skip writes nothing, and a
// a failed disable throws on the zone controller, so `disabled` always reports the real state
export function observedTeeState(result: TeeConfigStepResult): boolean | null {
  if (result.action === 'disabled') return false;
  if (result.success === true && (result.action === 'enabled' || result.skipped === true)) return true;
  return null;
}

export const sanitizationReportSchema = z.object({
  version: z.string().optional(),
  standards_reference: z.array(z.string()).optional(),
  job_id: z.string().optional(),
  mode: z.string().optional(),
  started_at: z.string().optional(),
  completed_at: z.string().optional(),
  duration_seconds: z.number().optional(),
  overall_result: z.string().optional(),
  tool: z.object({ name: z.string(), version: z.string() }).partial().optional(),
  holder_teardown: z.record(z.unknown()).optional(),
  disks: z.array(z.record(z.unknown())).optional(),
  preserved_disks: z.array(z.record(z.unknown())).optional(),
  skipped_disks: z.array(z.record(z.unknown())).optional(),
});

export type SanitizationReport = z.infer<typeof sanitizationReportSchema>;

export const WIPE_STEP_NAMES = ['wipe_disks', 'disk_wipe'] as const;
