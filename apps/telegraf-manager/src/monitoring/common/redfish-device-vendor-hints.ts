import {
  decideStack,
  IDENTITY_RULES,
  isAcceleratorMember,
  isHostSystemPath,
  readIdentityDocuments,
  type IdentityWarning,
} from '@repo/redfish-identity';
import { isRecord, type BmcStackId } from '@repo/utils';

import { logInfo, logWarning } from '../../logger';

import type { VendorHints } from './device-vendor-hints';
import { GpuLayout, defaultVendorHints } from './device-vendor-hints';

export { GpuLayout, defaultVendorHints } from './device-vendor-hints';
export type { VendorHints } from './device-vendor-hints';

const APP_CLASS_NAME = 'redfish-vendor-hints';

const KNOWN_BASELINE_CHASSIS_IDS: readonly string[] = ['1', 'System.Embedded.1', 'Self', 'chassis'];

// GPU (not host-CPU) Processor member ids: Dell "Video.Slot.21-1", NVIDIA/AMI "GPU_SXM_1", Cisco
// "GPU_1". Host CPUs ("CPU.Socket.N"/"Proc N") are excluded — their ProcessorMetrics lack GPU telemetry.
const GPU_PROCESSOR_ID_RE = /^(?:Video\b|GPU[_\-0-9])/i;
// Host CPU member ids: CPU0, CPU1, DevType1_CPU0, CPU.Socket.1, cpu0, bare 1/2 (hpe/lenovo/supermicro).
// Applied only after the GPU filter rejects a member, so an accelerator named GPU_1 never reaches it.
const CPU_PROCESSOR_ID_RE = /^\d+$|cpu|^proc/i;

// Guards against pathological counts on composable/multi-node firmware.
const MAX_SYSTEMS_WALKED = 8;
const MAX_GPU_CHASSIS_WALKED = 16;
const MAX_STORAGE_CONTROLLERS = 8;
// Each member becomes one GET per scrape cycle, so this bounds BMC load on hosts that
// enumerate many (largely virtual) interfaces.
const MAX_MEMBERS_COLLECTED = 24;

function extractOdataPaths(body: Record<string, unknown>, key: string): string[] {
  const entries = body[key];
  if (!Array.isArray(entries)) return [];
  const paths: string[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const odataId = entry['@odata.id'];
    if (typeof odataId !== 'string') continue;
    const trimmed = odataId.replace(/\/+$/, '');
    if (trimmed !== '') paths.push(trimmed);
  }
  return paths;
}

// Drives are listed on the storage controller as a `Drives` array, not a sub-collection.
function extractDriveMemberPaths(controller: Record<string, unknown>): string[] {
  return extractOdataPaths(controller, 'Drives');
}

function extractMemberPaths(collection: Record<string, unknown>): string[] {
  return extractOdataPaths(collection, 'Members');
}

// GPU processor paths a chassis claims via Links.Processors. On HGX firmware this is the only route
// to the GPU processors — their baseboard system is unlisted in /Systems.
function extractLinkedProcessorPaths(chassis: Record<string, unknown>): string[] {
  const links = chassis.Links;
  if (!isRecord(links)) return [];
  const entries = links.Processors;
  if (!Array.isArray(entries)) return [];
  const paths: string[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const odataId = entry['@odata.id'];
    if (typeof odataId !== 'string') continue;
    const trimmed = odataId.replace(/\/+$/, '');
    if (trimmed !== '' && GPU_PROCESSOR_ID_RE.test(trimmed.split('/').pop() ?? '')) paths.push(trimmed);
  }
  return paths;
}

const CISCO_GPU_CHASSIS_RE = /^GPU_(\d+)$/;
const HGX_GPU_PLAIN_RE = /^HGX_GPU_\d+$/;
const HGX_GPU_SXM_RE = /^HGX_GPU_SXM_\d+$/;
const NVSWITCH_CHASSIS_RE = /^HGX_NVSwitch_\d+$/i;

const LENOVO_GPU_RE = /\/Processors\/GPU\d+\/?$/;
const SUPERMICRO_GPU_RE = /\/PCIeDevices\/GPU\d+\/?$/;

// A GPU processor's PCIe slot ordinal, from its Links.PCIeDevice path (".../slot_17" -> 17), and the
// Lenovo per-slot thermal sensor whose Name is "PCIe {ordinal} Temp" (not "OverTemp"/"Margin").
const LENOVO_PCIE_SLOT_RE = /slot[_-]?(\d+)$/i;
const LENOVO_PCIE_TEMP_NAME_RE = /^PCIe (\d+) Temp$/i;

function gpuMemberOrdinal(path: string): number {
  const segment = path.replace(/\/+$/, '').split('/').pop() ?? '';
  const match = /\d+/.exec(segment);
  return match === null ? Number.MAX_SAFE_INTEGER : Number.parseInt(match[0], 10);
}

function extractPcieSlotOrdinal(processor: Record<string, unknown>): number | null {
  const links = processor['Links'];
  if (!isRecord(links)) return null;
  const device = links['PCIeDevice'];
  if (!isRecord(device)) return null;
  const odataId = device['@odata.id'];
  if (typeof odataId !== 'string') return null;
  const match = LENOVO_PCIE_SLOT_RE.exec(odataId.replace(/\/+$/, ''));
  return match === null ? null : Number.parseInt(match[1], 10);
}

// Maps each PCIe slot ordinal to its temperature sensor path. Sensor ids are opaque ("90L0"), so the
// collection is fetched $expand'd to read Name; firmware that rejects $expand yields no Name and no map.
function mapPcieTempSensorsBySlot(collection: Record<string, unknown>): Map<number, string> {
  const bySlot = new Map<number, string>();
  const members = collection['Members'];
  if (!Array.isArray(members)) return bySlot;
  for (const member of members) {
    if (!isRecord(member)) continue;
    if (member['ReadingType'] !== 'Temperature') continue;
    const name = member['Name'];
    if (typeof name !== 'string') continue;
    const match = LENOVO_PCIE_TEMP_NAME_RE.exec(name);
    if (match === null) continue;
    const odataId = member['@odata.id'];
    if (typeof odataId !== 'string') continue;
    const trimmed = odataId.replace(/\/+$/, '');
    if (trimmed !== '') bySlot.set(Number.parseInt(match[1], 10), trimmed);
  }
  return bySlot;
}

const SERVICE_ROOT = '/redfish/v1/';

type GpuProbe = 'dellGpuSensors' | 'lenovoProcessors' | 'supermicroSlots' | 'graphicsControllers' | 'none';

type LayoutRule = { readonly probe: GpuProbe; readonly trailingSlash: boolean };

const NO_GPU_PROBE: LayoutRule = { probe: 'none', trailingSlash: false };

const STACK_LAYOUT_RULE = {
  idrac9: { probe: 'dellGpuSensors', trailingSlash: false },
  xcc2: { probe: 'lenovoProcessors', trailingSlash: false },
  ilo4: { probe: 'none', trailingSlash: true },
  'cisco-cbmc': NO_GPU_PROBE,
  supermicro: { probe: 'supermicroSlots', trailingSlash: false },
  'supermicro-openbmc': { probe: 'supermicroSlots', trailingSlash: false },
  // hgx hosts such as the nationgate nh9246 list their gpus only under GraphicsControllers
  'ami-megarac': { probe: 'graphicsControllers', trailingSlash: false },
  'aivres-ast2600': { probe: 'graphicsControllers', trailingSlash: false },
  'aivres-openbmc': { probe: 'graphicsControllers', trailingSlash: false },
  unknown: 'serviceRootVendor',
} as const satisfies Record<BmcStackId, LayoutRule | 'serviceRootVendor'>;

// a board that no identity rule names, or whose identity reads fail, still gets a layout from its vendor
const VENDOR_LAYOUT_RULE: ReadonlyMap<string, LayoutRule> = new Map<string, LayoutRule>([
  ['dell', STACK_LAYOUT_RULE.idrac9],
  ['lenovo', STACK_LAYOUT_RULE.xcc2],
  ['hp', STACK_LAYOUT_RULE.ilo4],
  ['supermicro', STACK_LAYOUT_RULE.supermicro],
  ['ami', STACK_LAYOUT_RULE['ami-megarac']],
  ['aivres', STACK_LAYOUT_RULE['aivres-ast2600']],
]);

export function layoutRuleFor(stack: BmcStackId, vendor: string): LayoutRule {
  const rule = STACK_LAYOUT_RULE[stack];
  return rule === 'serviceRootVendor' ? (VENDOR_LAYOUT_RULE.get(vendor) ?? NO_GPU_PROBE) : rule;
}

export interface RedfishProbeClient {
  authRejected: boolean;
  // no id clears every device; discovery shares one client, so it clears only the device it is about to read
  resetAuth(deviceId?: string): void;
  get(
    bmcIp: string,
    path: string,
    options: { username: string; password: string; jobId?: string; signal?: AbortSignal; simThermal?: boolean },
  ): Promise<Record<string, unknown> | null>;
}

export function memberCount(body: Record<string, unknown>): number {
  const count = body['Members@odata.count'];
  if (typeof count === 'number' && Number.isInteger(count)) {
    return count;
  }
  const members = body['Members'];
  return Array.isArray(members) ? members.length : 0;
}

export function identifyVendor(root: Record<string, unknown>): {
  vendor: string;
  variant: string | null;
} {
  const rawVendor = root['Vendor'];
  const raw = (typeof rawVendor === 'string' ? rawVendor : '').trim();
  const redfishVersion = typeof root['RedfishVersion'] === 'string' ? (root['RedfishVersion'] as string) : null;

  if (raw) {
    if (raw.toLowerCase().startsWith('cisco')) {
      return { vendor: 'cisco', variant: null };
    }
    return { vendor: raw.toLowerCase(), variant: redfishVersion };
  }

  const oemRaw = root['Oem'];
  const oem = isRecord(oemRaw) ? oemRaw : {};
  const oemKeys = Object.keys(oem);
  if (oemKeys.includes('Hp')) {
    return { vendor: 'hp', variant: redfishVersion };
  }
  if (oemKeys.includes('Public')) {
    const publicNode = oem['Public'];
    const publicObj = isRecord(publicNode) ? publicNode : {};
    const mfrRaw = publicObj['Manufacturer'];
    const mfr = typeof mfrRaw === 'string' ? mfrRaw : '';
    if (mfr.trim().toUpperCase() === 'AIVRES') {
      return { vendor: 'aivres', variant: redfishVersion };
    }
  }
  return { vendor: '', variant: redfishVersion };
}

export function extractChassisMemberIds(chassisCollection: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const members = chassisCollection['Members'];
  if (!Array.isArray(members)) {
    return ids;
  }
  for (const m of members) {
    if (!isRecord(m)) continue;
    const odataRaw = m['@odata.id'];
    const odataId = (typeof odataRaw === 'string' ? odataRaw : '').replace(/\/+$/, '');
    if (odataId) {
      const lastSlash = odataId.lastIndexOf('/');
      ids.push(lastSlash === -1 ? odataId : odataId.slice(lastSlash + 1));
    }
  }
  return ids;
}

export function pickHgxChassisIds(memberIds: readonly string[]): string[] {
  const plain = memberIds.filter((c) => HGX_GPU_PLAIN_RE.test(c)).sort();
  if (plain.length > 0) {
    return plain;
  }
  return memberIds.filter((c) => HGX_GPU_SXM_RE.test(c)).sort();
}

export function pickBaselineChassisId(memberIds: readonly string[]): string {
  for (const known of KNOWN_BASELINE_CHASSIS_IDS) {
    if (memberIds.includes(known)) {
      return known;
    }
  }
  // No conventional host chassis (AMI's MI300X HMC exposes none); the sole non-accelerator member is
  // the host baseboard — BMC_0 on that firmware — where thermal/power live. Guess '1' only if unclear.
  const hostLike = memberIds.filter((c) => !isAcceleratorMember(c));
  if (hostLike.length === 1) return hostLike[0];
  return '1';
}

// Chassis members on an accelerator-host (AMI MI300X HMC) that are neither the host baseline nor a
// known accelerator/baseboard — an unrecognised chassis that may carry telemetry we skip.
export function unrecognizedChassisMembers(memberIds: readonly string[], baselineChassisId: string): string[] {
  if (KNOWN_BASELINE_CHASSIS_IDS.includes(baselineChassisId)) return [];
  return memberIds.filter((c) => c !== baselineChassisId && !isAcceleratorMember(c));
}

type ProbeTarget = {
  readonly bmcIp: string;
  readonly username: string;
  readonly password: string;
  readonly deviceId: string;
};

type GpuLayoutHints = Pick<VendorHints, 'gpuLayout' | 'gpuCount' | 'gpuSlots' | 'gpuChassisIds'>;

const NO_GPU_LAYOUT: GpuLayoutHints = { gpuLayout: GpuLayout.NONE, gpuCount: 0, gpuSlots: [], gpuChassisIds: [] };

function countedLayout(gpuLayout: GpuLayout, gpuCount: number): GpuLayoutHints {
  return gpuCount > 0 ? { ...NO_GPU_LAYOUT, gpuLayout, gpuCount } : NO_GPU_LAYOUT;
}

export class RedfishDeviceVendorHints {
  constructor(private readonly probe: RedfishProbeClient) {}

  // deviceId is the only key the proxy transport needs; bmcIp/username/password are threaded empty
  // and ignored downstream (the zone controller proxy resolves creds by device_id, via jobId=deviceId).
  async get(deviceId: string): Promise<VendorHints> {
    this.probe.resetAuth(String(deviceId));
    try {
      return await this.discover({
        bmcIp: '',
        username: '',
        password: '',
        deviceId: String(deviceId),
      });
    } finally {
      // this client outlives every device, so a departed one would otherwise keep its state, and the
      // refreshed credentials it holds, until the process ends
      this.probe.resetAuth(String(deviceId));
    }
  }

  private async discover(args: ProbeTarget): Promise<VendorHints> {
    const { bmcIp, username, password, deviceId } = args;

    const root = await this.probe.get(bmcIp, SERVICE_ROOT, { username, password, jobId: deviceId });
    if (root === null) {
      logWarning(`vendor-hints: /redfish/v1/ unreachable for ${deviceId}`, {
        appClassName: APP_CLASS_NAME,
        jobId: deviceId,
      });
      return defaultVendorHints();
    }

    const { vendor } = identifyVendor(root);

    const chassis = await this.probe.get(bmcIp, '/redfish/v1/Chassis', { username, password, jobId: deviceId });
    // without Chassis the GPU layout is unknowable; a blank result gets the short negative TTL
    if (chassis === null) {
      logWarning(`vendor-hints: /redfish/v1/Chassis unreachable for ${deviceId}`, {
        appClassName: APP_CLASS_NAME,
        jobId: deviceId,
      });
      return defaultVendorHints();
    }
    const chassisMemberIds = extractChassisMemberIds(chassis);

    const baselineChassisId = pickBaselineChassisId(chassisMemberIds);
    const unrecognized = unrecognizedChassisMembers(chassisMemberIds, baselineChassisId);
    if (unrecognized.length > 0) {
      logWarning(
        `vendor-hints: device ${deviceId} exposes unrecognised chassis member(s) [${unrecognized.join(', ')}] beyond the known host/accelerator set — may carry ungathered telemetry`,
        { appClassName: APP_CLASS_NAME, jobId: deviceId },
      );
    }
    const hgxChassisIds = pickHgxChassisIds(chassisMemberIds);
    const nvswitchChassisIds = chassisMemberIds.filter((c) => NVSWITCH_CHASSIS_RE.test(c)).sort();
    const ciscoGpuCount = chassisMemberIds.reduce((acc, c) => acc + (CISCO_GPU_CHASSIS_RE.test(c) ? 1 : 0), 0);

    let layout: GpuLayoutHints = NO_GPU_LAYOUT;
    let stack: BmcStackId | null = null;
    let baselineUrlTrailingSlash = false;

    if (hgxChassisIds.length > 0) {
      layout = { ...NO_GPU_LAYOUT, gpuLayout: GpuLayout.NVIDIA_HGX, gpuChassisIds: hgxChassisIds };
    } else if (ciscoGpuCount) {
      layout = { ...NO_GPU_LAYOUT, gpuLayout: GpuLayout.CISCO_CBMC, gpuCount: ciscoGpuCount };
    } else {
      stack = await this.resolveStack(args, root);
      const rule = layoutRuleFor(stack, vendor);
      baselineUrlTrailingSlash = rule.trailingSlash;
      layout = await this.probeGpuLayout(args, rule.probe);
      if (layout.gpuLayout === GpuLayout.NONE && vendor === '' && rule.probe !== 'graphicsControllers') {
        layout = await this.probeGpuLayout(args, 'graphicsControllers');
      }
    }
    const { gpuLayout, gpuCount, gpuSlots, gpuChassisIds } = layout;

    // Both HGX naming styles, not just the Sensors-preferred one: the SXM form is the
    // stub for sensors but still carries the Links.Processors association.
    const gpuChassisMemberIds = chassisMemberIds.filter(
      (c) => HGX_GPU_PLAIN_RE.test(c) || HGX_GPU_SXM_RE.test(c) || CISCO_GPU_CHASSIS_RE.test(c),
    );
    const { gpuProcessorPaths, cpuProcessorPaths } = await this.probeGpuProcessorPaths(
      bmcIp,
      username,
      password,
      deviceId,
      gpuChassisMemberIds,
    );
    const { drivePaths, nicPaths, systemPath } = await this.probeStorageAndNicPaths(
      bmcIp,
      username,
      password,
      deviceId,
      baselineChassisId,
    );

    const gpuTempSensorPaths =
      gpuLayout === GpuLayout.LENOVO_XCC
        ? await this.probeLenovoGpuTempSensorPaths(
            bmcIp,
            username,
            password,
            deviceId,
            baselineChassisId,
            gpuProcessorPaths,
          )
        : [];

    logInfo(
      `vendor-hints: ${deviceId} vendor=${vendor || 'unknown'} stack=${stack ?? 'not-read'} layout=${gpuLayout} baseline=${baselineChassisId} ` +
        `gpus=${gpuCount || gpuChassisIds.length || gpuSlots.length} nvswitches=${nvswitchChassisIds.length} ` +
        `gpuProcessors=${gpuProcessorPaths.length} cpus=${cpuProcessorPaths.length} drives=${drivePaths.length} nics=${nicPaths.length}`,
      { appClassName: APP_CLASS_NAME, jobId: deviceId },
    );
    return {
      vendor,
      systemPath: systemPath ?? defaultVendorHints().systemPath,
      baselineChassisId,
      baselineUrlTrailingSlash,
      gpuLayout,
      gpuCount,
      gpuSlots,
      gpuChassisIds,
      nvswitchChassisIds,
      gpuProcessorPaths,
      gpuTempSensorPaths,
      cpuProcessorPaths,
      drivePaths,
      nicPaths,
    };
  }

  private async resolveStack(target: ProbeTarget, root: Record<string, unknown>): Promise<BmcStackId> {
    const { bmcIp, username, password, deviceId } = target;
    const { documents, failure } = await readIdentityDocuments(SERVICE_ROOT, async (path) => {
      const body =
        path === SERVICE_ROOT ? root : await this.probe.get(bmcIp, path, { username, password, jobId: deviceId });
      return body === null ? { kind: 'failed', reason: 'noResponse' } : { kind: 'read', body };
    });
    if (failure !== null) return this.unknownStack(deviceId, failure);
    const decision = decideStack(documents, (stack) => IDENTITY_RULES[stack]);
    return decision.kind === 'resolved' ? decision.match.stack : this.unknownStack(deviceId, decision.warning);
  }

  private unknownStack(deviceId: string, warning: IdentityWarning): 'unknown' {
    logWarning(
      `vendor-hints: no BMC stack for ${deviceId}, so its ServiceRoot vendor picks the GPU layout: ${JSON.stringify(warning)}`,
      { appClassName: APP_CLASS_NAME, jobId: deviceId },
    );
    return 'unknown';
  }

  private async probeGpuLayout(target: ProbeTarget, probe: GpuProbe): Promise<GpuLayoutHints> {
    const { bmcIp, username, password, deviceId } = target;
    switch (probe) {
      case 'dellGpuSensors':
        return countedLayout(GpuLayout.DELL_IDRAC9, await this.probeDellGpuCount(bmcIp, username, password, deviceId));
      case 'lenovoProcessors':
        return countedLayout(GpuLayout.LENOVO_XCC, await this.probeLenovoGpuCount(bmcIp, username, password, deviceId));
      case 'supermicroSlots': {
        const gpuSlots = await this.probeSupermicroSlots(bmcIp, username, password, deviceId);
        return gpuSlots.length > 0
          ? { ...NO_GPU_LAYOUT, gpuLayout: GpuLayout.SUPERMICRO_ASPEED, gpuSlots }
          : NO_GPU_LAYOUT;
      }
      case 'graphicsControllers':
        return countedLayout(
          GpuLayout.GRAPHICS_CONTROLLER,
          await this.probeGraphicsControllerGpus(bmcIp, username, password, deviceId),
        );
      case 'none':
        return NO_GPU_LAYOUT;
    }
  }

  // Drive and NIC member paths: Systems -> Storage -> each controller's Drives, and
  // Systems -> EthernetInterfaces.
  private async probeStorageAndNicPaths(
    bmcIp: string,
    username: string,
    password: string,
    deviceId: string,
    baselineChassisId: string,
  ): Promise<{ drivePaths: readonly string[]; nicPaths: readonly string[]; systemPath: string | null }> {
    const drives = new Set<string>();
    const nics = new Set<string>();
    const get = (path: string) => this.probe.get(bmcIp, path, { username, password, jobId: deviceId });

    const systems = await get('/redfish/v1/Systems');
    // GETs below an accelerator baseboard (AMI's MI300X "UBB") hang on the slow GPU-baseboard link and
    // overload the BMC into root timeouts
    const hostSystems = extractMemberPaths(systems ?? {}).filter(isHostSystemPath);
    for (const systemPath of hostSystems.slice(0, MAX_SYSTEMS_WALKED)) {
      const nicCollection = await get(`${systemPath}/EthernetInterfaces`);
      for (const p of extractMemberPaths(nicCollection ?? {}).slice(0, MAX_MEMBERS_COLLECTED)) nics.add(p);

      const storage = await get(`${systemPath}/Storage`);
      // ami lists storage as Storages, linking drives under Chassis/1/Drives that answer 500 while the same
      // drive answers under its storage unit
      const storages = storage === null ? await get(`${systemPath}/Storages`) : null;
      for (const controllerPath of extractMemberPaths(storage ?? storages ?? {}).slice(0, MAX_STORAGE_CONTROLLERS)) {
        const body = await get(controllerPath);
        if (!body) continue;
        for (const p of extractDriveMemberPaths(body).slice(0, MAX_MEMBERS_COLLECTED)) {
          if (storages === null) {
            drives.add(p);
            continue;
          }
          // a drive answering at neither path is dropped, or every scrape would record its 500 against the bmc
          const local = `${controllerPath}/Drives/${p.split('/').pop() ?? ''}`;
          if ((await get(local)) !== null) drives.add(local);
          else if (local !== p && (await get(p)) !== null) drives.add(p);
          else
            logWarning(`vendor-hints: drive ${p} answers at no path for ${deviceId}, skipped`, {
              appClassName: APP_CLASS_NAME,
              jobId: deviceId,
            });
        }
      }
    }

    // Cisco (and any firmware without Systems/EthernetInterfaces) carries NICs as NetworkPorts under
    // the chassis NetworkAdapters instead; only walked when the standard path found nothing.
    if (nics.size === 0) {
      const adapters = await get(`/redfish/v1/Chassis/${baselineChassisId}/NetworkAdapters`);
      for (const adapterPath of extractMemberPaths(adapters ?? {}).slice(0, MAX_MEMBERS_COLLECTED)) {
        const ports = await get(`${adapterPath}/NetworkPorts`);
        for (const p of extractMemberPaths(ports ?? {}).slice(0, MAX_MEMBERS_COLLECTED)) nics.add(p);
      }
    }
    return { drivePaths: [...drives].sort(), nicPaths: [...nics].sort(), systemPath: hostSystems[0] ?? null };
  }

  // Two firmware topologies, each blind to the other's GPUs: Dell lists GPUs in the host's
  // Systems→Processors; HGX GPUs hang off an unlisted baseboard, reached via each GPU chassis's Links.Processors.
  private async probeGpuProcessorPaths(
    bmcIp: string,
    username: string,
    password: string,
    deviceId: string,
    gpuChassisMemberIds: readonly string[],
  ): Promise<{ gpuProcessorPaths: readonly string[]; cpuProcessorPaths: readonly string[] }> {
    const paths = new Set<string>();
    const cpuPaths = new Set<string>();

    for (const chassisId of gpuChassisMemberIds.slice(0, MAX_GPU_CHASSIS_WALKED)) {
      const chassis = await this.probe.get(bmcIp, `/redfish/v1/Chassis/${chassisId}`, {
        username,
        password,
        jobId: deviceId,
      });
      if (chassis) {
        for (const path of extractLinkedProcessorPaths(chassis)) paths.add(path);
      }
    }

    const systems = await this.probe.get(bmcIp, '/redfish/v1/Systems', { username, password, jobId: deviceId });
    for (const systemPath of extractMemberPaths(systems ?? {})
      .filter(isHostSystemPath)
      .slice(0, MAX_SYSTEMS_WALKED)) {
      const processors = await this.probe.get(bmcIp, `${systemPath}/Processors`, {
        username,
        password,
        jobId: deviceId,
      });
      if (!processors) continue;
      for (const path of extractMemberPaths(processors)) {
        const memberId = path.split('/').pop() ?? '';
        if (GPU_PROCESSOR_ID_RE.test(memberId)) paths.add(path);
        else if (CPU_PROCESSOR_ID_RE.test(memberId)) cpuPaths.add(path);
      }
    }

    return { gpuProcessorPaths: [...paths].sort(), cpuProcessorPaths: [...cpuPaths].sort() };
  }

  private async probeDellGpuCount(
    bmcIp: string,
    username: string,
    password: string,
    deviceId: string,
  ): Promise<number> {
    const body = await this.probe.get(bmcIp, '/redfish/v1/Systems/System.Embedded.1/Oem/Dell/DellGPUSensors', {
      username,
      password,
      jobId: deviceId,
    });
    if (!body) return 0;
    return memberCount(body);
  }

  private async probeLenovoGpuCount(
    bmcIp: string,
    username: string,
    password: string,
    deviceId: string,
  ): Promise<number> {
    const body = await this.probe.get(bmcIp, '/redfish/v1/Systems/1/Processors', {
      username,
      password,
      jobId: deviceId,
    });
    if (!body) return 0;
    const members = body['Members'];
    if (!Array.isArray(members)) return 0;
    let n = 0;
    for (const m of members) {
      if (!isRecord(m)) continue;
      const odata = '@odata.id' in m ? m['@odata.id'] : undefined;
      if (odata === undefined || odata === null || odata === '' || odata === 0 || odata === false) {
        continue;
      }
      if (Array.isArray(odata) && odata.length === 0) continue;
      if (isRecord(odata) && Object.keys(odata).length === 0) continue;
      if (typeof odata !== 'string') continue;
      if (LENOVO_GPU_RE.test(odata)) {
        n += 1;
      }
    }
    return n;
  }

  // XCC exposes no GPU-die temperature and no ProcessorMetrics; each GPU's only thermal is its PCIe-slot
  // sensor. Returned aligned to GPU-number order (element i is GPU i+1), '' where unresolved.
  private async probeLenovoGpuTempSensorPaths(
    bmcIp: string,
    username: string,
    password: string,
    deviceId: string,
    baselineChassisId: string,
    gpuProcessorPaths: readonly string[],
  ): Promise<string[]> {
    const orderedGpus = [...gpuProcessorPaths].sort((a, b) => gpuMemberOrdinal(a) - gpuMemberOrdinal(b));
    if (orderedGpus.length === 0) return [];

    const slotByGpu: (number | null)[] = [];
    for (const path of orderedGpus) {
      const processor = await this.probe.get(bmcIp, path, { username, password, jobId: deviceId });
      slotByGpu.push(processor === null ? null : extractPcieSlotOrdinal(processor));
    }
    if (slotByGpu.every((slot) => slot === null)) return [];

    const sensors = await this.probe.get(
      bmcIp,
      `/redfish/v1/Chassis/${baselineChassisId}/Sensors?$expand=.($levels=1)`,
      { username, password, jobId: deviceId },
    );
    const sensorBySlot = mapPcieTempSensorsBySlot(sensors ?? {});

    return slotByGpu.map((slot) => (slot === null ? '' : (sensorBySlot.get(slot) ?? '')));
  }

  private async probeSupermicroSlots(
    bmcIp: string,
    username: string,
    password: string,
    deviceId: string,
  ): Promise<number[]> {
    const coll = await this.probe.get(bmcIp, '/redfish/v1/Chassis/1/PCIeDevices', {
      username,
      password,
      jobId: deviceId,
    });
    if (!coll) return [];
    const members = coll['Members'];
    if (!Array.isArray(members)) return [];
    const gpuPaths: string[] = [];
    for (const m of members) {
      if (!isRecord(m)) continue;
      const odata = '@odata.id' in m ? m['@odata.id'] : undefined;
      if (odata === undefined || odata === null || odata === '' || odata === 0 || odata === false) {
        continue;
      }
      if (Array.isArray(odata) && odata.length === 0) continue;
      if (isRecord(odata) && Object.keys(odata).length === 0) continue;
      if (typeof odata !== 'string') continue;
      if (SUPERMICRO_GPU_RE.test(odata)) {
        gpuPaths.push(odata);
      }
    }
    const slots: number[] = [];
    for (const path of gpuPaths) {
      const dev = await this.probe.get(bmcIp, path, { username, password, jobId: deviceId });
      if (!dev) continue;
      const oemRaw: unknown = 'Oem' in dev ? dev['Oem'] : {};
      if (!isRecord(oemRaw)) continue;
      const supermicroRaw: unknown = 'Supermicro' in oemRaw ? oemRaw['Supermicro'] : {};
      let supermicroObj: Record<string, unknown>;
      if (
        supermicroRaw === null ||
        supermicroRaw === undefined ||
        supermicroRaw === 0 ||
        supermicroRaw === '' ||
        supermicroRaw === false
      ) {
        supermicroObj = {};
      } else if (Array.isArray(supermicroRaw) && supermicroRaw.length === 0) {
        supermicroObj = {};
      } else if (isRecord(supermicroRaw) && Object.keys(supermicroRaw).length === 0) {
        supermicroObj = {};
      } else if (isRecord(supermicroRaw)) {
        supermicroObj = supermicroRaw;
      } else {
        continue;
      }
      const slot = supermicroObj['GPUSlot'];
      if (typeof slot === 'number' && Number.isInteger(slot)) {
        slots.push(slot);
      }
    }
    return slots.sort((a, b) => a - b);
  }

  private async probeGraphicsControllerGpus(
    bmcIp: string,
    username: string,
    password: string,
    deviceId: string,
  ): Promise<number> {
    const coll = await this.probe.get(bmcIp, '/redfish/v1/Systems/1/GraphicsControllers', {
      username,
      password,
      jobId: deviceId,
    });
    if (!coll) return 0;
    return memberCount(coll);
  }
}

export class RecordedProbeClient implements RedfishProbeClient {
  authRejected = false;
  readonly calls: string[] = [];
  private readonly recordings: Record<string, Record<string, unknown>>;
  private readonly rejectPassword: string | null;

  constructor(
    recordings: Record<string, Record<string, unknown>>,
    options: { rejectAuthForPassword?: string | null } = {},
  ) {
    this.recordings = { ...recordings };
    this.rejectPassword = options.rejectAuthForPassword ?? null;
  }

  resetAuth(): void {
    this.authRejected = false;
  }

  async get(
    _bmcIp: string,
    path: string,
    options: { username?: string; password?: string; jobId?: string },
  ): Promise<Record<string, unknown> | null> {
    this.calls.push(path);
    if (this.rejectPassword !== null && options.password === this.rejectPassword) {
      this.authRejected = true;
      return null;
    }
    const body = this.recordings[path];
    // Empty recordings must surface as null so the root-probe early-return fires ({} is truthy).
    if (body === undefined) return null;
    if (Object.keys(body).length === 0) return null;
    return body;
  }
}
