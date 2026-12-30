import { LIVE_OS_SLUGS, SCAN_FAILURE_REASON_LIST } from '@repo/utils';
import { z } from 'zod';
import { BootExpectedSchema, BootTrailSchema, PxeMacSourceSchema } from './boot-trail';
import { internalNamePrefixSchema } from './device-name-prefixes';
import { IpxeBuildTargetSchema } from './ipam';

export const CommissioningScanRequestSchema = z.object({
  subnets: z
    .array(z.string().cidr({ message: 'Each subnet must be a valid CIDR (e.g. 10.0.0.0/24)' }))
    .min(1)
    .max(50)
    .optional()
    .describe(
      'Optional CIDR override, each within a MANAGEMENT prefix of the zone; when omitted, every MANAGEMENT prefix of the zone is scanned',
    ),
});
export type CommissioningScanRequest = z.infer<typeof CommissioningScanRequestSchema>;

export const CommissioningScanResponseSchema = z.object({
  sessionId: z.string().describe('Scan-session id used to poll aggregated results across all scanned subnets'),
  subnets: z.array(z.string()).describe('The CIDR subnets that were enqueued for scanning'),
});
export type CommissioningScanResponse = z.infer<typeof CommissioningScanResponseSchema>;

export const CommissioningManagementSubnetsResponseSchema = z.object({
  subnets: z
    .array(z.string().describe('A MANAGEMENT prefix of the zone, as a normalized CIDR (e.g. "10.99.1.0/24")'))
    .describe("The zone's MANAGEMENT prefixes, used to populate the commissioning scan-target selector"),
});
export type CommissioningManagementSubnetsResponse = z.infer<typeof CommissioningManagementSubnetsResponseSchema>;

export const ScannedDeviceSchema = z.object({
  id: z.null().describe('Always null for newly discovered devices'),
  bmcMac: z.string().describe('BMC interface MAC address'),
  bmcIp: z.string().describe('BMC IP address discovered via scan'),
  nicMac: z.string().describe('NIC MAC from iPXE pending data enrichment'),
  nicIp: z.string().describe('NIC IP from iPXE pending data enrichment'),
  hasIpmi: z.boolean().describe('Whether IPMI was detected on this device'),
  hasRedfish: z.boolean().describe('Whether Redfish was detected on this device'),
  serial: z.string().describe('Serial number from iPXE pending data enrichment'),
  boardSerial: z.string().describe('Board serial from iPXE pending data enrichment'),
  chassisSerial: z.string().describe('Chassis serial from iPXE pending data enrichment'),
  manufacturer: z.string().describe('Manufacturer from iPXE pending data enrichment'),
  enriched: z.boolean().describe('Whether this device was enriched with iPXE pending data'),
  enrichmentRead: z
    .enum(['ok', 'unavailable'])
    .default('unavailable')
    .describe(
      "Whether the iPXE pending store could be read for this device: 'ok' means enriched is an answer, 'unavailable' means it could not be checked",
    ),
  commissioningStatus: z
    .enum(['Detected', 'InProgress', 'Done', 'Failed'])
    .describe('State for the scanned device, derived from a matched in-progress/commissioned device'),
});
export type ScannedDevice = z.infer<typeof ScannedDeviceSchema>;

export const ScanFailureReasonSchema = z
  .enum(SCAN_FAILURE_REASON_LIST)
  .describe('Why a subnet scan failed, as a key of the shared scan failure registry that carries its title and remedy');

export const ScanSubnetStateSchema = z.object({
  subnet: z.string().describe('CIDR of the subnet this state describes'),
  status: z
    .enum(['queued', 'discovering', 'probing', 'complete', 'failed'])
    .describe(
      "Where the subnet scan is: 'queued' until the zone controller picks the job up, 'discovering' while it finds hosts, 'probing' while it checks the hosts for IPMI and Redfish (reserved; not reported yet), then 'complete' or 'failed'",
    ),
  startedAtMs: z
    .number()
    .int()
    .nullable()
    .describe(
      'Hub clock, epoch milliseconds, when the scan job was enqueued; null when the stored plan predates timing',
    ),
  runningAtMs: z
    .number()
    .int()
    .nullable()
    .describe(
      'Hub clock, epoch milliseconds, when the zone controller first reported the scan step running; null until then',
    ),
  deadlineAtMs: z
    .number()
    .int()
    .nullable()
    .describe(
      'Zone controller clock, epoch milliseconds, by which the zone controller expects to finish the subnet; null when it published none',
    ),
  budgetMs: z
    .number()
    .int()
    .nullable()
    .describe(
      'Milliseconds the zone controller budgeted for the subnet when it published the deadline; null when it published none',
    ),
  completedAtMs: z
    .number()
    .int()
    .nullable()
    .describe('Hub clock, epoch milliseconds, when the result or failure was stored; null while the scan runs'),
  hostsFound: z
    .number()
    .int()
    .nullable()
    .describe('Hosts that answered host discovery on this subnet; null until the subnet completes'),
  knownDevices: z
    .number()
    .int()
    .nullable()
    .describe(
      'Hosts on this subnet whose BMC already belongs to a registered device; null until the session completes',
    ),
  newDevices: z
    .number()
    .int()
    .nullable()
    .describe('Hosts on this subnet reported as newly discovered devices; null until the session completes'),
  error: z
    .object({
      reason: ScanFailureReasonSchema,
      message: z
        .string()
        .describe(
          "The zone controller's failure text verbatim, or the hub's own when the plan never produced a result",
        ),
    })
    .nullable()
    .describe("Why the subnet failed; null unless status is 'failed'"),
});
export type ScanSubnetState = z.infer<typeof ScanSubnetStateSchema>;

export const CommissioningScanProgressSchema = z.object({
  startedAtMs: z
    .number()
    .int()
    .nullable()
    .describe(
      'Hub clock, epoch milliseconds, when the session was created; null for a session stored before timing was recorded',
    ),
  subnetsTotal: z.number().int().describe('Number of subnets in the session'),
  subnetsSettled: z.number().int().describe("Number of subnets whose state is 'complete' or 'failed'"),
  subnets: z.array(ScanSubnetStateSchema).describe('One state per subnet, in the order the session enqueued them'),
});
export type CommissioningScanProgress = z.infer<typeof CommissioningScanProgressSchema>;

export const CommissioningScanPollResponseSchema = z.object({
  status: z.enum(['pending', 'complete']).describe('Aggregated scan status across the session'),
  progress: CommissioningScanProgressSchema.optional().describe('Per-subnet progress, present while status is pending'),
  result: z
    .object({
      devices: z.array(ScannedDeviceSchema).describe('New (not-yet-registered) devices discovered by the scan'),
      total: z.number().describe('Total number of discovered devices'),
      hostsTotal: z
        .number()
        .int()
        .describe('Distinct hosts that answered host discovery across every completed subnet'),
      knownDevices: z
        .number()
        .int()
        .describe('Hosts whose BMC already belongs to a registered device, so they are absent from devices'),
      partial: z.boolean().describe('True when one or more subnet scans failed, so the device list may be incomplete'),
      subnetsTotal: z.number().describe('Number of subnets the session attempted to scan'),
      subnetsFailed: z
        .number()
        .describe(
          'Number of subnets whose scan failed or errored on the zone controller and were omitted from the results',
        ),
      failedSubnets: z
        .array(
          z.object({
            subnet: z.string().describe('CIDR of the subnet whose scan failed'),
            error: z
              .string()
              .describe("The zone controller's reason for the failure when it gave one, else 'scan failed'"),
          }),
        )
        .describe(
          'Every subnet counted in subnetsFailed with its reason, so an empty device list can be told apart from a scan that failed',
        ),
      subnets: z
        .array(ScanSubnetStateSchema)
        .describe(
          'Final state of every subnet, with its host, known-device and new-device counts and any failure reason',
        ),
    })
    .optional()
    .describe('Scan results, present when status is complete (may be partial — check the partial flag)'),
});
export type CommissioningScanPollResponse = z.infer<typeof CommissioningScanPollResponseSchema>;

export const CommissioningEnrichRequestSchema = z.object({
  bmcIp: z.string().describe('BMC IP address to enrich'),
  bmcUsername: z.string().describe('BMC username used to reach the BMC'),
  bmcPassword: z.string().describe('BMC password used to reach the BMC'),
  liveOs: z
    .enum(LIVE_OS_SLUGS)
    .optional()
    .describe(
      'Live OS layer the zone controller boots for this enrich; omit to boot the zone live OS (the zone setting, else the platform default, else `brokkr-live`)',
    ),
});
export type CommissioningEnrichRequest = z.infer<typeof CommissioningEnrichRequestSchema>;

export const CommissioningEnrichResponseSchema = z.object({
  success: z
    .literal(true)
    .describe('Always true: every failure to enqueue the enrich_via_pxe saga is an error response'),
  planId: z
    .string()
    .describe('Plan id of the enqueued enrich_via_pxe saga; poll its status via the enrich-status endpoint'),
});
export type CommissioningEnrichResponse = z.infer<typeof CommissioningEnrichResponseSchema>;

export const CommissioningEnrichStatusResponseSchema = z.object({
  status: z
    .enum(['pending', 'complete', 'failed', 'expired', 'unknown'])
    .describe(
      'Enrich saga status from the zone controller plan, or from the lifecycle job when the plan is gone: pending (in flight), complete, ' +
        'failed (a step or the plan failed, also when the plan was cancelled afterwards; error holds the detail), expired ' +
        '(the plan is gone past its grace window — the device never booted `brokkr-live` — or was cancelled with no failed step), or unknown ' +
        '(a plan exists that this hub could not read; poll again rather than treat it as pending).',
    ),
  error: z.string().nullable().describe('Failure detail (e.g. the failed step error) when status is failed'),
});
export type CommissioningEnrichStatusResponse = z.infer<typeof CommissioningEnrichStatusResponseSchema>;

export const CommissioningRefreshEnrichmentRequestSchema = z.object({
  devices: z.array(ScannedDeviceSchema).describe('Scanned devices to re-check against iPXE pending data'),
});
export type CommissioningRefreshEnrichmentRequest = z.infer<typeof CommissioningRefreshEnrichmentRequestSchema>;

export const CommissioningRefreshEnrichmentResponseSchema = z.object({
  devices: z
    .array(ScannedDeviceSchema)
    .describe('The submitted devices with NIC MAC/serial enrichment fields refreshed from iPXE pending data'),
});
export type CommissioningRefreshEnrichmentResponse = z.infer<typeof CommissioningRefreshEnrichmentResponseSchema>;

export const CommissioningBootDeviceSchema = z
  .enum(['pxe', 'cdrom'])
  .describe(
    "Device the zone controller boots the box from on each lifecycle reboot: 'cdrom' boots the BMC virtual media, 'pxe' the network",
  );

export const CommissioningDeviceInputSchema = z.object({
  internalNamePrefix: internalNamePrefixSchema('Server'),
  bmcMac: z.string().describe('BMC MAC address'),
  bmcIp: z.string().describe('BMC IP address'),
  bmcUsername: z.string().describe('BMC username'),
  bmcPassword: z.string().describe('BMC password'),
  nicMac: z.string().optional().describe('Boot NIC MAC from iPXE pending data enrichment'),
  nicIp: z.string().optional().describe('Boot NIC IP from iPXE pending data enrichment (PXE-time IP)'),
  osIp: z
    .string()
    .optional()
    .describe('Operator-supplied primary OS IP for eth0; supersedes the PXE-time NIC IP when set'),
  serial: z.string().optional().describe('Device serial number from iPXE pending data enrichment'),
  liveOs: z
    .enum(LIVE_OS_SLUGS)
    .optional()
    .describe('Live OS layer this device boots while commissioning; omit to use the zone default'),
  ipxeBuildTarget: IpxeBuildTargetSchema.optional().describe(
    'PXE boot firmware this device chains while commissioning, kept on the server once qualified; omit to inherit the prefix on first commission, or to keep the previous choice on retry',
  ),
  purgeTtys: z
    .boolean()
    .optional()
    .describe(
      'Leave serial consoles off the live boot and the deployed OS, kept on the server once qualified; omit to keep them on first commission, or to keep the previous choice on retry',
    ),
  bootDevice: CommissioningBootDeviceSchema.optional().describe(
    "Omit for pxe on first commission, or to keep the previous choice on retry; send 'pxe' to clear a 'cdrom' override",
  ),
});
export type CommissioningDeviceInput = z.infer<typeof CommissioningDeviceInputSchema>;

export const CommissioningValidateRequestSchema = z.object({
  devices: z
    .array(CommissioningDeviceInputSchema)
    .describe('Devices to validate (IPMI connectivity) before commissioning'),
});
export type CommissioningValidateRequest = z.infer<typeof CommissioningValidateRequestSchema>;

const IpmiTestResultSchema = z.object({
  bmcIp: z.string().describe('BMC IP tested'),
  success: z.boolean().describe('Whether the test passed'),
  message: z.string().describe('Detail message'),
});

export const CommissioningValidateResponseSchema = z.object({
  success: z.boolean().describe('Whether validation completed'),
  message: z.string().describe('Status message'),
  ipmiTestResults: z.array(IpmiTestResultSchema).describe('IPMI connectivity test results per device'),
  totalDevices: z.number().describe('Total number of devices tested'),
  successfulTests: z.number().describe('Number of devices that passed IPMI validation'),
  failedTests: z.number().describe('Number of devices that failed IPMI validation'),
});
export type CommissioningValidateResponse = z.infer<typeof CommissioningValidateResponseSchema>;

export const CommissioningDevicesRequestSchema = z.object({
  devices: z.array(CommissioningDeviceInputSchema).describe('Devices to commission with credentials'),
});
export type CommissioningDevicesRequest = z.infer<typeof CommissioningDevicesRequestSchema>;

export const CommissioningRetryRequestSchema = z.object({
  device: CommissioningDeviceInputSchema.describe(
    'The device to re-commission. Retry soft-deletes the failed commissioning device and commissions a fresh one, so the BMC credentials must be re-supplied (the prior sealed creds are zone-bound and invalidated on soft-delete).',
  ),
});
export type CommissioningRetryRequest = z.infer<typeof CommissioningRetryRequestSchema>;

export const CommissioningDevicesResponseSchema = z.object({
  success: z.boolean().describe('Whether at least one device began commissioning'),
  message: z.string().describe('Status message'),
  processedDevices: z.number().describe('Number of devices in the request'),
  createdCount: z.number().describe('Number of devices that began commissioning'),
  failedCount: z.number().describe('Number of devices that failed to start'),
  deviceIds: z.array(z.string()).describe('Hydra OS Device UUIDs created (role=null commissioning records)'),
  failedDevices: z
    .array(z.object({ bmcMac: z.string().describe('Device BMC MAC'), error: z.string().describe('Failure reason') }))
    .optional()
    .describe('Devices that failed to start, with reasons'),
});
export type CommissioningDevicesResponse = z.infer<typeof CommissioningDevicesResponseSchema>;

export const StepReasonSchema = z.object({
  code: z.string().describe('Boot code the failure names, for example PXE-117 or ONB-02'),
  stage: z
    .string()
    .nullable()
    .describe('Boot stage the zone controller blamed (chain, network, image or agent); null for a hub-owned wait'),
  detail: z.string().describe('Operator-facing sentence describing the evidence, without the code prefix'),
});
export type StepReason = z.infer<typeof StepReasonSchema>;

export const SagaStepSchema = z.object({
  name: z.string().describe('Step identifier (e.g. "reboot_to_live", "disk_wipe")'),
  operation: z.string().describe('Human-readable operation description'),
  status: z.string().describe('Step status: pending, running, complete, or failed'),
  phase: z.string().describe('Saga phase: commission, provision, or deprovision'),
  startedAt: z.string().nullable().describe('ISO timestamp when the step started'),
  completedAt: z.string().nullable().describe('ISO timestamp when the step completed'),
  error: z.string().nullable().describe('Error message if the step failed'),
  deadlineAtMs: z
    .number()
    .int()
    .nullable()
    .describe(
      'Epoch milliseconds by which the zone controller expects a running wait step to finish, from the deadline it published in the step result; null when the step carries none',
    ),
  reason: StepReasonSchema.nullable()
    .optional()
    .describe('The structured cause a failed wait left in its step result; null or absent when the step carries none'),
});
export type SagaStep = z.infer<typeof SagaStepSchema>;

export const CommissioningProgressItemSchema = z.object({
  deviceId: z.string().describe('Hydra OS Device UUID (the commissioning record; role=null until acknowledged)'),
  bmcMac: z.string().nullable().describe('BMC MAC address'),
  bmcIp: z.string().nullable().describe('BMC IP address (host, no mask)'),
  nicMac: z.string().nullable().describe('Boot NIC (eth0) MAC address'),
  nicIp: z.string().nullable().describe('Boot NIC (eth0) IP address (host, no mask)'),
  serial: z.string().nullable().describe('Device system serial'),
  deviceStatus: z.string().describe('Device.status (PLANNED/ACTIVE/…)'),
  zoneId: z.string().nullable().describe('Zone the device is being commissioned into'),
  zoneOnline: z.boolean().describe('Whether the zone controller is currently online (ZoneStatus.isOnline)'),
  lifecycleFailed: z
    .boolean()
    .describe('Durable terminal-failure marker (Server.lifecycleStatus === FAILED and no commission Job is active)'),
  lifecycleQualified: z
    .boolean()
    .describe(
      'Durable qualified marker (Server.lifecycleStatus === INVENTORY and no commission Job is active); drives Done independent of Redis saga steps',
    ),
  sagaSteps: z.array(SagaStepSchema).describe('Per-step saga progress from the zone controller (Redis plan steps)'),
  cancelledAttempts: z
    .number()
    .int()
    .nonnegative()
    .describe('How many earlier attempts of this commissioning a full retry abandoned, as recorded on the saga plan'),
  createdAt: z.string().describe('ISO timestamp the commissioning device was created'),
  updatedAt: z.string().describe('ISO timestamp of last device update (bumped on retry; stall baseline)'),
});
export type CommissioningProgressItem = z.infer<typeof CommissioningProgressItemSchema>;

export const CommissioningProgressResponseSchema = z.object({
  success: z.boolean().describe('Whether the progress fetch succeeded'),
  data: z.array(CommissioningProgressItemSchema).optional().describe('Commissioning devices (role=null) for the zone'),
  message: z.string().optional().describe('Status message'),
});
export type CommissioningProgressResponse = z.infer<typeof CommissioningProgressResponseSchema>;

export const CommissioningActionResponseSchema = z.object({
  success: z.boolean().describe('Whether the action succeeded'),
  message: z.string().describe('Human-readable status message'),
});
export type CommissioningActionResponse = z.infer<typeof CommissioningActionResponseSchema>;

export const CommissioningBootTrailQuerySchema = z.object({
  macs: z
    .string()
    .optional()
    .describe(
      'Comma-separated candidate PXE MACs of the machine in the order to try them; any MAC notation is accepted',
    ),
  bmcIp: z
    .string()
    .optional()
    .describe('BMC address of the machine, used to find its iPXE pending record and the MAC that record names'),
  expectedSince: z
    .string()
    .datetime()
    .optional()
    .describe(
      'When a network boot became expected, ISO 8601, for example when the enrich attempt powered the machine on; absent means no boot is expected and silence is not a finding',
    ),
});
export type CommissioningBootTrailQuery = z.infer<typeof CommissioningBootTrailQuerySchema>;

export const CommissioningBootTrailResponseSchema = z.object({
  zoneId: z.string().uuid().describe('Zone whose zone controller Redis was read'),
  bmcIp: z.string().nullable().describe('BMC address the trail was asked for; null when the query named none'),
  pxeMac: z.string().nullable().describe('Canonical MAC the trail was read for; null when no candidate remained'),
  pxeMacSource: PxeMacSourceSchema.describe(
    "Why that MAC: 'marker' when the zone controller recorded a boot for it, 'address' when the iPXE pending record named it, 'name-order' when only the query did",
  ),
  candidateMacs: z.array(z.string()).describe('The other candidate MACs, in the order they were tried'),
  trail: BootTrailSchema,
  bootExpected: BootExpectedSchema.describe('The expectation the query stated; drives whether silence is a finding'),
  evaluated: z
    .object({
      bootTrail: z.boolean().describe('False when the zone controller Redis was unreadable'),
      gateway: z
        .boolean()
        .describe(
          'Always false for a machine with no Device row: the netplan dry-run needs one, so PXE-117 is not evaluated here',
        ),
    })
    .describe('Which checks ran for this machine; a check that did not run is reported here, never as a pass'),
  readAt: z.string().datetime().describe('Hub clock at read time'),
});
export type CommissioningBootTrailResponse = z.infer<typeof CommissioningBootTrailResponseSchema>;
