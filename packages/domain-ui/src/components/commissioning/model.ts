import {
  CommissioningBootDeviceSchema,
  CommissioningScanPollResponseSchema,
  DEVICE_NAME_PREFIXES,
  IpxeBuildTargetSchema,
  LiveOsSlugSchema,
  ScannedDeviceSchema,
  ScanSubnetStateSchema,
  type CommissioningDeviceInput,
  type CommissioningProgressItem,
  type IpxeBuildTarget,
  type SagaStep,
  type ScannedDevice,
  type ScanSubnetState,
  type ZoneLiveOs,
} from '@repo/api-client';
import { lastWhere } from '../../hooks/onboarding-attempt';

import {
  HYDRAOS_LIVE_CHECK_OPERATION,
  HYDRAOS_LIVE_CHECK_STEP,
  HYDRAOS_LIVE_WAIT_OPERATION,
  HYDRAOS_LIVE_WAIT_STEP,
  ipInCidr,
  ipv4ToInt,
  LIVE_OS_SLUGS,
  scanFailureSpec,
  type LiveOsSlug,
  type ScanFailureReasonSpec,
} from '@repo/utils';
import { z } from 'zod';

export const SCAN_POLL_INTERVAL_MS = 3e3;
export const PROGRESS_POLL_INTERVAL_MS = 1e4;
// how long past its published deadline a subnet may stay unreported before the page calls the scan stuck; absorbs ordinary zone-controller-to-client clock skew
export const SCAN_STUCK_GRACE_MS = 30_000;
const COMMISSIONING_TERMINAL_PHASE = 'deprovision';
const CYCLE_PHASES: readonly string[] = ['commission', 'provision', 'deprovision'];

export type CommissioningStatus = 'InProgress' | 'Stalled' | 'Done' | 'Failed' | 'NoServer';

export const LiveOsChoiceSchema = z.union([z.literal('zone-default'), LiveOsSlugSchema]);
export type LiveOsChoice = z.infer<typeof LiveOsChoiceSchema>;

export const IpxeTargetChoiceSchema = z.union([z.literal('inherit'), IpxeBuildTargetSchema]);
export type IpxeTargetChoice = z.infer<typeof IpxeTargetChoiceSchema>;

export const BootDeviceChoiceSchema = CommissioningBootDeviceSchema;

export const DeviceCredentialsSchema = z.object({
  bmcUsername: z.string(),
  bmcPassword: z.string(),
  bmcMac: z.string(),
  osIp: z.string(),
  // entries saved before the field existed read as the zone default
  liveOs: LiveOsChoiceSchema.catch('zone-default'),
  internalNamePrefix: z.enum(DEVICE_NAME_PREFIXES.Server).catch(DEVICE_NAME_PREFIXES.Server[0]),
  ipxeBuildTarget: IpxeTargetChoiceSchema.catch('inherit'),
  purgeTtys: z.boolean().catch(false),
  bootDevice: BootDeviceChoiceSchema.catch('pxe'),
});
export type DeviceCredentials = z.infer<typeof DeviceCredentialsSchema>;

export const EMPTY_CREDS: DeviceCredentials = {
  bmcUsername: '',
  bmcPassword: '',
  bmcMac: '',
  osIp: '',
  liveOs: 'zone-default',
  internalNamePrefix: DEVICE_NAME_PREFIXES.Server[0],
  ipxeBuildTarget: 'inherit',
  purgeTtys: false,
  bootDevice: 'pxe',
};

// the request omits the zone default so the hub resolves the zone's live OS
export function liveOsOverride(creds: DeviceCredentials): LiveOsSlug | undefined {
  return creds.liveOs === 'zone-default' ? undefined : creds.liveOs;
}

// the request omits inherit so the reservation keeps the prefix target
export function ipxeTargetOverride(creds: DeviceCredentials): IpxeBuildTarget | undefined {
  return creds.ipxeBuildTarget === 'inherit' ? undefined : creds.ipxeBuildTarget;
}

// exactly the contract's fields: the admin contract refuses unknown keys
export type CommissionTarget = {
  bmcMac: string | null;
  bmcIp: string | null;
  nicMac: string | null;
  nicIp: string | null;
  serial: string | null;
};

export function commissionPayload(device: CommissionTarget, creds: DeviceCredentials): CommissioningDeviceInput {
  return {
    bmcMac: creds.bmcMac || device.bmcMac || '',
    bmcIp: device.bmcIp ?? '',
    bmcUsername: creds.bmcUsername,
    bmcPassword: creds.bmcPassword,
    nicMac: device.nicMac || undefined,
    nicIp: device.nicIp || undefined,
    osIp: creds.osIp || undefined,
    serial: device.serial || undefined,
    liveOs: liveOsOverride(creds),
    ipxeBuildTarget: ipxeTargetOverride(creds),
    purgeTtys: creds.purgeTtys,
    bootDevice: creds.bootDevice,
    internalNamePrefix: creds.internalNamePrefix,
  };
}

export function liveOsChoices(zone: ZoneLiveOs | null): LiveOsChoice[] {
  return ['zone-default', ...(zone?.options.map((option) => option.slug) ?? LIVE_OS_SLUGS)];
}

export function liveOsLabel(choice: LiveOsChoice, zone: ZoneLiveOs | null): string {
  const nameOf = (slug: LiveOsSlug) => zone?.options.find((option) => option.slug === slug)?.name ?? slug;
  if (choice !== 'zone-default') return nameOf(choice);
  return zone ? `Zone default (${nameOf(zone.liveOs ?? zone.platformDefault)})` : 'Zone default';
}

export const ScansSchema = z.array(ScannedDeviceSchema);
export const CredentialsByKeySchema = z.record(DeviceCredentialsSchema);
export const StringByKeySchema = z.record(z.string());
export const CapabilitiesByKeySchema = z.record(z.object({ hasIpmi: z.boolean(), hasRedfish: z.boolean() }));
export const IsoOrNullSchema = z.string().nullable();

export const PartialScanSchema = CommissioningScanPollResponseSchema.shape.result
  .unwrap()
  .pick({ subnetsTotal: true, failedSubnets: true });
export type PartialScan = z.infer<typeof PartialScanSchema>;

export function scanFailureLine(failed: PartialScan['failedSubnets'][number]): string {
  return `Scan of ${failed.subnet} failed: ${failed.error}`;
}
export function partialScanWarning(scan: PartialScan): string {
  return [
    `Partial scan: ${scan.failedSubnets.length} of ${scan.subnetsTotal} subnets failed — devices on those subnets are not listed. Rescan to retry.`,
    ...scan.failedSubnets.map(scanFailureLine),
  ].join('\n');
}
// a failed subnet names its reason; one that arrives without an error object reads as the unclassified failure
export function subnetFailure(state: ScanSubnetState): { spec: ScanFailureReasonSpec; message: string } {
  const spec = scanFailureSpec(state.error?.reason ?? 'unknown');
  return { spec, message: state.error?.message ?? spec.title };
}
export function partialScanFromSubnets(subnets: ScanSubnetState[]): PartialScan | null {
  const failed = subnets.filter((s) => s.status === 'failed');
  if (failed.length === 0) return null;
  return {
    subnetsTotal: subnets.length,
    failedSubnets: failed.map((s) => ({ subnet: s.subnet, error: subnetFailure(s).message })),
  };
}

// the scan session this tab is polling; it lives in sessionStorage so a reload resumes the poll
export const ScanRunSchema = z.object({
  sessionId: z.string(),
  subnets: z.array(z.string()),
  startedAt: z.string(),
});
export type ScanRun = z.infer<typeof ScanRunSchema>;

export const ScanSummarySchema = z.object({
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number(),
  subnetsTotal: z.number().int(),
  hostsTotal: z.number().int(),
  knownDevices: z.number().int(),
  newDevices: z.number().int(),
  subnets: z.array(ScanSubnetStateSchema),
});
export type ScanSummary = z.infer<typeof ScanSummarySchema>;

export function pluralize(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

// why the table is empty, one line per subnet of the last scan; a subnet that found devices is no reason and adds none
export function emptyScanLines(summary: ScanSummary | null): string[] {
  if (summary === null) return [];
  return summary.subnets.flatMap((s) => {
    if (s.status === 'failed') return [scanFailureLine({ subnet: s.subnet, error: subnetFailure(s).message })];
    if (s.status !== 'complete' || (s.newDevices ?? 0) > 0) return [];
    const hosts = s.hostsFound ?? 0;
    const known = s.knownDevices ?? 0;
    if (known === 0) return [`No BMC answered on ${s.subnet}.`];
    const registered = known === hosts ? `all ${known}` : `${known}`;
    return [`${pluralize(hosts, 'host')} answered on ${s.subnet} and ${registered} are already registered.`];
  });
}

export function storageFor(kind: 'local' | 'session'): Storage | null {
  if (typeof window === 'undefined') return null;
  return kind === 'local' ? window.localStorage : window.sessionStorage;
}

// a value that does not parse reads as absent, so a stale or hand-edited entry can never crash the page
export function readStored<T>(
  storage: Storage | null,
  key: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  fallback: T,
): T {
  try {
    const raw = storage?.getItem(key) ?? null;
    if (raw === null) return fallback;
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}
export function writeStored(storage: Storage | null, key: string, value: unknown): void {
  try {
    storage?.setItem(key, JSON.stringify(value));
  } catch (error) {
    console.info('Failed to persist commissioning state', error);
  }
}

export function normalizeMac(mac: string | null | undefined): string {
  return (mac ?? '').replace(/[:\-.]/g, '').toLowerCase();
}
export function formatMacInput(raw: string): string {
  const hex = raw
    .replace(/[^0-9a-fA-F]/g, '')
    .toUpperCase()
    .slice(0, 12);
  return hex.match(/.{1,2}/g)?.join(':') ?? '';
}
export function identityKey(mac: string | null | undefined, ip: string | null | undefined): string {
  const normMac = normalizeMac(mac);
  if (normMac) return `mac:${normMac}`;
  const host = (ip ?? '').split('/')[0].trim().toLowerCase();
  return host ? `ip:${host}` : '';
}
type BmcAddress = { bmcMac: string | null; bmcIp: string | null };
// a scan row often knows only the bmc ip, so a mac-first identity would never match it to its commissioning row
export function sameBmc(a: BmcAddress, b: BmcAddress): boolean {
  const mac = identityKey(a.bmcMac, null);
  if (mac !== '' && mac === identityKey(b.bmcMac, null)) return true;
  const ip = identityKey(null, a.bmcIp);
  return ip !== '' && ip === identityKey(null, b.bmcIp);
}
// the commissioning row a scanned bmc became; the oldest one when its mac names one and its ip another
export function matchedProgressItem(
  bmc: BmcAddress,
  items: CommissioningProgressItem[],
): CommissioningProgressItem | undefined {
  return items
    .filter((item) => sameBmc(bmc, item))
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())[0];
}
// the bmc ip keys a scanned row: every scan row has one, and enrichment can fill in the bmc mac, which must not move the key
export function deviceKey(d: ScannedDevice): string {
  return d.bmcIp || d.bmcMac;
}

// the refresh route answers for the devices it was sent; every other row keeps what the scan found
export function mergeDevices(current: ScannedDevice[], refreshed: ScannedDevice[]): ScannedDevice[] {
  const byKey = new Map(refreshed.map((d) => [deviceKey(d), d]));
  return current.map((d) => byKey.get(deviceKey(d)) ?? d);
}

export function upsertDevice(current: ScannedDevice[], device: ScannedDevice): ScannedDevice[] {
  const key = deviceKey(device);
  if (!current.some((d) => deviceKey(d) === key)) return [...current, device];
  return current.map((d) => (deviceKey(d) === key ? device : d));
}

// a scan answers only for the subnets it covered; a row on any other subnet keeps what its own scan found
export function replaceDevicesInSubnets(
  current: ScannedDevice[],
  scanned: string[],
  found: ScannedDevice[],
): ScannedDevice[] {
  const foundKeys = new Set(found.map(deviceKey));
  const kept = current.filter((d) => !foundKeys.has(deviceKey(d)) && !scanned.some((cidr) => ipInCidr(d.bmcIp, cidr)));
  return [...kept, ...found];
}

export function summarizeSubnets(subnets: string[], maxShown = 2): string {
  if (subnets.length <= maxShown) return subnets.join(', ');
  return `${subnets.slice(0, maxShown).join(', ')} +${subnets.length - maxShown}`;
}
// null selection = "all management subnets", so subnets added later join the default selection automatically.
export function effectiveSubnetSelection(selected: string[] | null, available: string[]): string[] {
  return selected === null ? available : selected.filter((s) => available.includes(s));
}
export function toggleSubnet(selected: string[] | null, available: string[], subnet: string): string[] {
  const current = effectiveSubnetSelection(selected, available);
  return current.includes(subnet) ? current.filter((s) => s !== subnet) : [...current, subnet];
}
// A full selection sends the empty scan-all body — the subnets override is capped at 50 entries server-side.
export function buildScanBody(selected: string[], available: string[]): { subnets?: string[] } {
  return selected.length === available.length ? {} : { subnets: selected };
}

function lastStepActivityMs(sagaSteps: SagaStep[]): number | null {
  let latest: number | null = null;
  for (const s of sagaSteps) {
    for (const ts of [s.startedAt, s.completedAt]) {
      if (!ts) continue;
      const t = Date.parse(ts);
      if (!Number.isNaN(t) && (latest === null || t > latest)) latest = t;
    }
  }
  return latest;
}
export function lastRunningStep(sagaSteps: SagaStep[]): SagaStep | null {
  return lastWhere(sagaSteps, (step) => step.status === 'running') ?? null;
}
export function lastFailedStep(sagaSteps: SagaStep[]): SagaStep | null {
  return lastWhere(sagaSteps, (step) => step.status === 'failed') ?? null;
}
export function isActiveStatus(status: CommissioningStatus): boolean {
  return status === 'InProgress' || status === 'Stalled' || status === 'NoServer';
}
export function deriveCommissioningStatus(item: CommissioningProgressItem, now: number): CommissioningStatus {
  // Durable DB lifecycle outlives the Redis saga plan — check both terminal markers before any ephemeral step state, else a qualified device with a stale failed step reads Failed instead of Done.
  if (item.lifecycleFailed) return 'Failed';
  if (item.lifecycleQualified) return 'Done';

  if (item.sagaSteps.some((s: SagaStep) => s.status === 'failed')) return 'Failed';

  // a retry's earlier qualify leaves a completed deprovision plan behind while the new run is still moving
  const active = item.sagaSteps.some((s: SagaStep) => s.status === 'running' || s.status === 'pending');
  const terminal = item.sagaSteps.filter((s: SagaStep) => s.phase === COMMISSIONING_TERMINAL_PHASE);
  if (!active && terminal.length > 0 && terminal.every((s: SagaStep) => s.status === 'complete')) return 'NoServer';

  // stalled means the zone controller published a deadline for the running step, it passed, and no step moved since
  const running = lastRunningStep(item.sagaSteps);
  if (running?.deadlineAtMs != null && now > running.deadlineAtMs) {
    const activity = lastStepActivityMs(item.sagaSteps);
    if (activity === null || activity <= running.deadlineAtMs) return 'Stalled';
  }

  return 'InProgress';
}

export const PHASE_TITLES: Record<string, string> = {
  commission: 'Server Prep',
  provision: 'Provision Test',
  deprovision: 'Deprovision',
};

// Full expected saga step sequence by phase, so un-run steps still render as pending. Must track zone controller execution order.
const DEFAULT_SAGA_STEPS: ReadonlyArray<{ name: string; operation: string; phase: string }> = [
  { name: 'ipmi_validation', operation: 'Validate IPMI credentials', phase: 'commission' },
  { name: 'redfish_standardize', operation: 'Standardize BIOS via Redfish', phase: 'commission' },
  { name: HYDRAOS_LIVE_CHECK_STEP, operation: HYDRAOS_LIVE_CHECK_OPERATION, phase: 'commission' },
  { name: 'disable_os_boot', operation: 'Disable OS boot options', phase: 'commission' },
  { name: 'live_reboot_power_off', operation: 'Power off server', phase: 'commission' },
  { name: 'live_reboot_verify_power_off', operation: 'Verify server powered off', phase: 'commission' },
  { name: 'live_reboot_set_boot_device', operation: 'Set boot device', phase: 'commission' },
  { name: 'live_reboot_verify_boot_device', operation: 'Verify boot device set', phase: 'commission' },
  { name: 'live_reboot_power_on', operation: 'Power on server', phase: 'commission' },
  { name: 'live_reboot_verify_power_on', operation: 'Verify server powered on', phase: 'commission' },
  { name: 'wait_for_dhcp_offer', operation: 'Wait for a DHCP request', phase: 'commission' },
  { name: 'wait_for_ipxe_chain', operation: 'Wait for the boot script fetch', phase: 'commission' },
  { name: HYDRAOS_LIVE_WAIT_STEP, operation: HYDRAOS_LIVE_WAIT_OPERATION, phase: 'commission' },
  { name: 'wait_for_agent_session', operation: 'Wait for agent gRPC session', phase: 'commission' },
  { name: 'disk_wipe', operation: 'Wipe all disks', phase: 'commission' },
  { name: 'collect_hardware', operation: 'Collect hardware facts', phase: 'commission' },
  { name: 'probe_serial_port', operation: 'Probe BMC serial console via SOL', phase: 'commission' },
  { name: 'disarm_custom_ipxe_boot', operation: 'Disarm custom iPXE boot', phase: 'provision' },
  { name: HYDRAOS_LIVE_CHECK_STEP, operation: HYDRAOS_LIVE_CHECK_OPERATION, phase: 'provision' },
  { name: 'live_reboot_power_off', operation: 'Power off server', phase: 'provision' },
  { name: 'live_reboot_verify_power_off', operation: 'Verify server powered off', phase: 'provision' },
  { name: 'live_reboot_set_boot_device', operation: 'Set boot device', phase: 'provision' },
  { name: 'live_reboot_verify_boot_device', operation: 'Verify boot device set', phase: 'provision' },
  { name: 'live_reboot_power_on', operation: 'Power on server', phase: 'provision' },
  { name: 'live_reboot_verify_power_on', operation: 'Verify server powered on', phase: 'provision' },
  { name: 'wait_for_dhcp_offer', operation: 'Wait for a DHCP request', phase: 'provision' },
  { name: 'wait_for_ipxe_chain', operation: 'Wait for the boot script fetch', phase: 'provision' },
  { name: HYDRAOS_LIVE_WAIT_STEP, operation: HYDRAOS_LIVE_WAIT_OPERATION, phase: 'provision' },
  { name: 'tee_config', operation: 'Configure TEE via Redfish', phase: 'provision' },
  { name: 'disable_os_boot', operation: 'Disable OS boot options', phase: 'provision' },
  { name: 'wait_for_agent_session', operation: 'Wait for agent gRPC session', phase: 'provision' },
  { name: 'resolve_deploy_target', operation: 'Resolve deploy target IP', phase: 'provision' },
  { name: 'wipe_disks', operation: 'Pre-deployment disk wipe', phase: 'provision' },
  { name: 'prepare_storage', operation: 'Partition and format disks', phase: 'provision' },
  { name: 'deploy_os', operation: 'Deploy operating system', phase: 'provision' },
  { name: 'arm_custom_ipxe_boot', operation: 'Arm custom iPXE boot', phase: 'provision' },
  { name: 'power_off', operation: 'Power off server', phase: 'provision' },
  { name: 'verify_power_off', operation: 'Verify server powered off', phase: 'provision' },
  { name: 'set_boot_device', operation: 'Set boot device', phase: 'provision' },
  { name: 'verify_boot_device', operation: 'Verify boot device set', phase: 'provision' },
  { name: 'power_on', operation: 'Power on server', phase: 'provision' },
  { name: 'verify_power_on', operation: 'Verify server powered on', phase: 'provision' },
  { name: 'ensure_sol_enabled', operation: 'Ensure SOL is enabled on BMC', phase: 'provision' },
  { name: 'sol_activation', operation: 'Activate SOL monitoring', phase: 'provision' },
  { name: 'provision_complete', operation: 'Finalize provision', phase: 'provision' },
  { name: 'phone_home', operation: 'Wait for phone home', phase: 'provision' },
  { name: HYDRAOS_LIVE_CHECK_STEP, operation: HYDRAOS_LIVE_CHECK_OPERATION, phase: 'deprovision' },
  { name: 'tee_disable', operation: 'Disable TEE via Redfish', phase: 'deprovision' },
  { name: 'disable_os_boot', operation: 'Disable OS boot options', phase: 'deprovision' },
  { name: 'ensure_sol_enabled', operation: 'Ensure SOL is enabled on BMC', phase: 'deprovision' },
  { name: 'sol_activation', operation: 'Activate SOL monitoring', phase: 'deprovision' },
  { name: 'power_off', operation: 'Power off server', phase: 'deprovision' },
  { name: 'verify_power_off', operation: 'Verify server powered off', phase: 'deprovision' },
  { name: 'set_boot_device', operation: 'Set boot device', phase: 'deprovision' },
  { name: 'verify_boot_device', operation: 'Verify boot device set', phase: 'deprovision' },
  { name: 'power_on', operation: 'Power on server', phase: 'deprovision' },
  { name: 'verify_power_on', operation: 'Verify server powered on', phase: 'deprovision' },
  { name: HYDRAOS_LIVE_WAIT_STEP, operation: HYDRAOS_LIVE_WAIT_OPERATION, phase: 'deprovision' },
  { name: 'disk_wipe', operation: 'Wipe all disks (NIST 800)', phase: 'deprovision' },
  { name: 'efi_cleanup', operation: 'Remove EFI boot entries', phase: 'deprovision' },
  { name: 'collect_hardware', operation: 'Collect hardware facts', phase: 'deprovision' },
  { name: 'device_promotion', operation: 'Promote to marketplace', phase: 'deprovision' },
] as const;

export type PhaseStatus = 'complete' | 'failed' | 'running' | 'pending';

export function getPhaseStatus(items: Array<{ status: string }>): PhaseStatus {
  if (items.some((s) => s.status === 'failed')) return 'failed';
  if (items.some((s) => s.status === 'running')) return 'running';
  if (items.length > 0 && items.every((s) => s.status === 'complete')) return 'complete';
  return 'pending';
}

export function phaseFraction(items: Array<{ status: string }>): number {
  if (items.length === 0) return 0;
  return items.filter((s) => s.status === 'complete').length / items.length;
}

export interface PhaseStepItem {
  name: string;
  label: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
  deadlineAtMs: number | null;
}

export interface Phase {
  key: string;
  title: string;
  items: PhaseStepItem[];
  progressSteps: Array<{ status: string }>;
}

const NO_TIMING = { startedAt: null, completedAt: null, error: null, deadlineAtMs: null };

const SETUP_STEPS: PhaseStepItem[] = [
  { name: 'server_created', label: 'Server created', status: 'complete', ...NO_TIMING },
  { name: 'credentials_saved', label: 'Credentials saved', status: 'complete', ...NO_TIMING },
];

export function buildPhases(item: CommissioningProgressItem, status: CommissioningStatus): Phase[] {
  const realStepMap = new Map((item.sagaSteps ?? []).map((s) => [`${s.name}:${s.phase}`, s]));
  const done = status === 'Done';
  const stepsIn = (phase: string) => (item.sagaSteps ?? []).filter((s) => s.phase === phase);
  // a phase's saga plan can expire from Redis while a later phase still runs; a completed later step proves it finished
  const agedOutButFinished = (phase: string): boolean =>
    stepsIn(phase).length === 0 &&
    CYCLE_PHASES.slice(CYCLE_PHASES.indexOf(phase) + 1).some((later) =>
      stepsIn(later).some((s) => s.status === 'complete'),
    );
  const sagaItems = (phase: string): PhaseStepItem[] => {
    const complete = done || agedOutButFinished(phase);
    const catalog = DEFAULT_SAGA_STEPS.filter((s) => s.phase === phase);
    const known = new Set(catalog.map((s) => s.name));
    // a step the zone controller ran that the catalog does not list still shows, after the listed ones of its phase
    const extra = (item.sagaSteps ?? []).filter((s) => s.phase === phase && !known.has(s.name));
    return [...catalog.map((s) => ({ name: s.name, operation: s.operation })), ...extra].map((s) => {
      const real = realStepMap.get(`${s.name}:${phase}`);
      return {
        name: s.name,
        label: s.operation,
        status: complete ? 'complete' : (real?.status ?? 'pending'),
        startedAt: real?.startedAt ?? null,
        completedAt: real?.completedAt ?? null,
        error: real?.error ?? null,
        deadlineAtMs: real?.deadlineAtMs ?? null,
      };
    });
  };
  const progressFor = (phase: string): Array<{ status: string }> =>
    done || agedOutButFinished(phase) ? [{ status: 'complete' }] : stepsIn(phase).map((s) => ({ status: s.status }));
  return [
    { key: 'setup', title: 'Setup', items: SETUP_STEPS, progressSteps: SETUP_STEPS },
    ...CYCLE_PHASES.map((phase) => ({
      key: phase,
      title: PHASE_TITLES[phase] ?? phase,
      items: sagaItems(phase),
      progressSteps: progressFor(phase),
    })),
  ];
}

export const SECONDARY_FILTER_IDS = ['awaiting', 'reachable'] as const;
export type SecondaryFilterId = (typeof SECONDARY_FILTER_IDS)[number];

export const SECONDARY_FILTERS: Record<
  SecondaryFilterId,
  { label: string; scanned: (d: ScannedDevice, hasCreds: boolean) => boolean; progress: () => boolean }
> = {
  awaiting: { label: 'Awaiting credentials', scanned: (_d, hasCreds) => !hasCreds, progress: () => false },
  reachable: { label: 'IPMI & Redfish active', scanned: (d) => d.hasIpmi && d.hasRedfish, progress: () => true },
};

export type SortCol = 'bmcMac' | 'bmcIp' | 'nicMac' | 'serial' | 'manufacturer' | 'status';
export type SortDir = 'asc' | 'desc';

export type CommissionColumnId = SortCol | 'capabilities' | 'credentials' | 'actions';

/** The table width in rem from which a column shows; 0 shows always. */
export type ColumnMinWidth = 0 | 48 | 64 | 80 | 96;

export type CommissionColumn = {
  id: CommissionColumnId;
  label: string;
  align?: 'right';
  minWidth: ColumnMinWidth;
} & ({ key: SortCol } | { key: null });

export const COMMISSION_COLUMNS: ReadonlyArray<CommissionColumn> = [
  { id: 'bmcMac', key: 'bmcMac', label: 'BMC MAC', minWidth: 48 },
  { id: 'bmcIp', key: 'bmcIp', label: 'BMC IP', minWidth: 0 },
  { id: 'nicMac', key: 'nicMac', label: 'NIC MAC', minWidth: 96 },
  { id: 'serial', key: 'serial', label: 'Serial', minWidth: 96 },
  { id: 'manufacturer', key: 'manufacturer', label: 'Manufacturer', minWidth: 80 },
  { id: 'capabilities', key: null, label: 'Capabilities', minWidth: 64 },
  { id: 'credentials', key: null, label: 'Credentials', minWidth: 48 },
  { id: 'status', key: 'status', label: 'Status', minWidth: 0 },
  { id: 'actions', key: null, label: 'Actions', align: 'right', minWidth: 0 },
];

export function compareSortCell(col: SortCol, dir: SortDir, a: string, b: string): number {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  let r: number;
  if (col === 'bmcIp') {
    const ai = ipv4ToInt(a);
    const bi = ipv4ToInt(b);
    r = ai !== null && bi !== null ? ai - bi : a.localeCompare(b);
  } else {
    r = a.toLowerCase().localeCompare(b.toLowerCase());
  }
  return dir === 'asc' ? r : -r;
}
