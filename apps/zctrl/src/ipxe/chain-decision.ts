import {
  DEFAULT_LIVE_OS,
  isIpxeCustomOs,
  isLiveOsSlug,
  LIVE_OS,
  LIVE_OS_SOURCES,
  type DiscoveryFlavor,
  type DiscoveryFlavorReason,
} from '@repo/utils';

import { getErrorMessage } from '../common/error-utils';
import type { DeviceRecord } from '../device-record/device-record.schema';
import { isPlaceholder } from '../device-record/device-record.schema';
import { logInfo, logWarning } from '../logger/logger.service';
import { normalizeDiscoveryMac } from '../wire';

import { sanitizeChainJobId } from './chain.helpers';
import { NIL_DEVICE_ID, NO_KERNEL_NETWORK, type RendererCall, type RenderForRecordContext } from './chain.types';
import { IpxeDeployTokenUnavailableError, IpxeServiceError } from './ipxe-errors';
import { archSlug, grubChainSupported, type RenderRequest } from './ipxe-renderer.helpers';

// C0 control chars (incl. CR/LF) + DEL would break out of the rendered iPXE line; string-built to keep literal control bytes out of source.
// eslint-disable-next-line no-control-regex -- deliberate: match C0 control chars + DEL
const CONTROL_CHARS = new RegExp('[\\u0000-\\u001f\\u007f]');

export function isSafeIpxeUrl(url: string): boolean {
  if (CONTROL_CHARS.test(url)) return false;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

export const MAX_KNOWN_RECORD_MISSING_RETRIES = 5;

export interface FlavorDecision {
  flavor: DiscoveryFlavor;
  flavorReason: DiscoveryFlavorReason;
  // set only when the lone synced flavor is not the one the record's live OS asks for
  wantedFlavor?: DiscoveryFlavor;
}

// a hub that predates live_os_source sends none; the slug still decides and the reason reads 'default'
function liveOsReason(source: string | null | undefined): DiscoveryFlavorReason {
  return LIVE_OS_SOURCES.find((known) => known === source) ?? 'default';
}

function isSingleFlavor(configured: readonly DiscoveryFlavor[]): configured is readonly [DiscoveryFlavor] {
  return configured.length === 1;
}

// a lone configured flavor is the only synced tree, so it boots every device; with both, an enrich override and then
// the record's live_os decide, and 'placeholder' names a boot the hub had no real record for
export function decideFlavor(
  liveOs: string | null | undefined,
  liveOsSource: string | null | undefined,
  configured: readonly DiscoveryFlavor[],
  placeholder: boolean,
  override: string | null = null,
): FlavorDecision {
  if (isSingleFlavor(configured)) {
    const served = configured[0];
    const wanted = isLiveOsSlug(liveOs) ? LIVE_OS[liveOs].flavor : served;
    return wanted === served
      ? { flavor: served, flavorReason: 'single-flavor' }
      : { flavor: served, flavorReason: 'single-flavor', wantedFlavor: wanted };
  }
  if (isLiveOsSlug(override)) return { flavor: LIVE_OS[override].flavor, flavorReason: 'enrich-override' };
  if (isLiveOsSlug(liveOs)) return { flavor: LIVE_OS[liveOs].flavor, flavorReason: liveOsReason(liveOsSource) };
  return { flavor: LIVE_OS[DEFAULT_LIVE_OS].flavor, flavorReason: placeholder ? 'placeholder' : 'default' };
}

// the converter writes `ip=<addr>::<gateway>:...`, so the address is the first colon-separated field
export function kernelIpFromParams(params: readonly string[]): string | null {
  const ipParam = params.find((param) => param.startsWith('ip='));
  if (ipParam === undefined) return null;
  const address = ipParam.slice('ip='.length).split(':')[0];
  return address === undefined || address === '' ? null : address;
}

export async function renderForRecord(ctx: RenderForRecordContext): Promise<string> {
  const { record, request, renderer } = ctx;
  const events = ctx.events;

  const arch = archSlug(request.buildarch);
  if (arch === null) {
    const kwargs = { buildarch: request.buildarch, platform: request.platform };
    return recordCall(events, () => renderer.render_unknown(kwargs), 'render_unknown', kwargs, null, ctx.jobId);
  }

  if (record === 'KNOWN_RECORD_MISSING') {
    const retries = request.retry_count ?? 0;
    if (retries >= MAX_KNOWN_RECORD_MISSING_RETRIES) {
      // Atom never republished after bounded retries: commission via the live OS rather than re-chain forever.
      return renderUnknownDiscovery(ctx, arch);
    }
    const kwargs = { retry_count: retries + 1 };
    return recordCall(events, () => renderer.render_retry(kwargs), 'render_retry', kwargs, null, ctx.jobId);
  }

  if (typeof record === 'string') {
    if (ctx.pendingRegistered ?? false) {
      return renderUnknownDiscovery(ctx, arch);
    }
    const retries = request.retry_count ?? 0;
    if (retries >= MAX_KNOWN_RECORD_MISSING_RETRIES) {
      return renderUnknownDiscovery(ctx, arch);
    }
    const kwargs = { retry_count: retries + 1 };
    return recordCall(events, () => renderer.render_retry(kwargs), 'render_retry', kwargs, null, ctx.jobId);
  }

  const customScript = await maybeRenderCustomIpxe(ctx);
  if (customScript !== null) return customScript;

  return generateScriptByStatus(record, request, arch, ctx);
}

const bootsInstalledOs = (record: DeviceRecord, discoverySlugs: ReadonlySet<string>): boolean =>
  !isPlaceholder(record) &&
  record.rescue_os == null &&
  record.installed_os != null &&
  !discoverySlugs.has(record.installed_os);

function discoverySlugsOf(ctx: RenderForRecordContext): ReadonlySet<string> {
  return new Set<string>([ctx.discoveryPlatformSlug ?? 'brokkr-discovery']);
}

function diskBootKwargs(request: RenderRequest, arch: string, jobId: string) {
  return {
    platform: request.platform,
    arch,
    job_id: jobId,
    grub_supported: grubChainSupported(arch, request.platform),
  };
}

// The script of a device that boots its installed OS: it carries no credential, no device id and no kernel network,
// and only the job id the request itself named.
export async function renderDiskBootOnly(ctx: RenderForRecordContext): Promise<string | null> {
  const { record, request, renderer, events } = ctx;
  const arch = archSlug(request.buildarch);
  if (arch === null || typeof record === 'string' || !bootsInstalledOs(record, discoverySlugsOf(ctx))) return null;

  const requestJobId = sanitizeChainJobId(ctx.jobId);
  const kwargs = diskBootKwargs(request, arch, requestJobId);
  return recordCall(events, () => renderer.render_disk(kwargs), 'render_disk', kwargs, record.id, requestJobId);
}

async function liveOsOverrideFor(ctx: RenderForRecordContext): Promise<string | null> {
  const mac = ctx.request.mac_address;
  if (!mac || !ctx.liveOsOverrideLookup) return null;
  try {
    return await ctx.liveOsOverrideLookup(normalizeDiscoveryMac(mac), ctx.jobId);
  } catch (error) {
    await logWarning(`enrich live OS lookup failed for ${mac}: ${getErrorMessage(error)}`, {
      jobId: ctx.jobId,
      appClassName: 'ipxe-chain',
    });
    return null;
  }
}

async function renderUnknownDiscovery(ctx: RenderForRecordContext, arch: string): Promise<string> {
  const { request, jobId, renderer, events } = ctx;
  const pendingRegistered = ctx.pendingRegistered ?? false;
  const hasMac = Boolean(request.mac_address);
  const perMacBuildable = pendingRegistered && hasMac;
  const decision = decideFlavor(null, null, ctx.discoveryFlavors, true, await liveOsOverrideFor(ctx));
  const kwargs = {
    arch,
    platform: request.platform,
    device_id: NIL_DEVICE_ID,
    serial_port: null,
    serial_baud: null,
    job_id: jobId,
    kernel_network: [] as string[],
    kernel_params: [] as string[],
    flavor: decision.flavor,
    mac: perMacBuildable ? request.mac_address : undefined,
    is_placeholder_device: perMacBuildable,
  };
  const script = await recordCall(
    events,
    () => renderer.render_discovery(kwargs),
    'render_discovery',
    kwargs,
    null,
    jobId,
  );
  ctx.onHandoff?.({ ...decision, kernelNetwork: 'dhcp', kernelIp: null, casperParams: 0, jobId: jobId || null });
  return script;
}

async function maybeRenderCustomIpxe(ctx: RenderForRecordContext): Promise<string | null> {
  const { record, request, jobId, renderer, events } = ctx;
  if (typeof record === 'string') return null;
  if (isPlaceholder(record)) return null;

  const status = (record.status ?? '').toLowerCase();
  const installedOs = record.installed_os ?? '';
  if (status !== 'provisioning' || !isIpxeCustomOs(installedOs)) {
    return null;
  }

  const effectiveJobId = sanitizeChainJobId(jobId || (record.last_job_id ?? ''));
  // Redis lookup only after the gates pass, and a lookup throw degrades to the normal boot path — a Redis outage must not 500 every boot.
  let ipxeUrl: string | null = ctx.redisIpxeUrl ?? null;
  if (!ipxeUrl && ctx.redisIpxeUrlLookup) {
    try {
      ipxeUrl = await ctx.redisIpxeUrlLookup(record.id, effectiveJobId);
    } catch {
      return null;
    }
  }
  if (!ipxeUrl) return null;
  // Even hub-minted URLs get the injection guard; unsafe values fall through to the status-based script instead of a poisoned boot script.
  if (!isSafeIpxeUrl(ipxeUrl)) return null;
  // an unwired guard refuses: the script carries the deployment OS token
  let mayServe = false;
  if (ctx.mayServeToken !== undefined) {
    try {
      mayServe = await ctx.mayServeToken(
        {
          route: 'chain-custom',
          clientIp: ctx.clientIp ?? '',
          deviceId: record.id,
          mac: null,
          subject: record.id,
        },
        effectiveJobId,
      );
    } catch (error) {
      await logWarning(`token-bearing guard failed for ${record.id}: ${getErrorMessage(error)}`, {
        jobId: effectiveJobId,
        appClassName: 'ipxe-chain',
      });
    }
  }
  if (!mayServe) return null;

  const kwargs = {
    ipxe_url: ipxeUrl,
    device_id: record.id,
    job_id: effectiveJobId,
  };
  try {
    return await recordCall(
      events,
      () => renderer.render_custom(kwargs),
      'render_custom',
      kwargs,
      record.id,
      effectiveJobId,
    );
  } catch (error) {
    if (error instanceof IpxeDeployTokenUnavailableError) {
      const retries = request.retry_count ?? 0;
      if (retries < MAX_KNOWN_RECORD_MISSING_RETRIES) {
        const retryKwargs = { retry_count: retries + 1 };
        return recordCall(
          events,
          () => renderer.render_retry(retryKwargs),
          'render_retry',
          retryKwargs,
          record.id,
          effectiveJobId,
        );
      }
    } else if (error instanceof IpxeServiceError) {
      return null;
    }
    throw error;
  }
}

async function generateScriptByStatus(
  record: DeviceRecord,
  request: RenderRequest,
  arch: string,
  ctx: RenderForRecordContext,
): Promise<string> {
  const { jobId, renderer, events } = ctx;
  const installedOs = record.installed_os ?? null;
  const rescueOs = record.rescue_os ?? null;
  const deviceId = record.id;
  const serialPort = record.serial_port_recommended ?? null;
  const serialBaud = record.serial_baud_recommended ?? null;
  const placeholder = isPlaceholder(record);
  const effectiveJobId = sanitizeChainJobId(jobId || (record.last_job_id ?? ''));
  const discoverySlugs = discoverySlugsOf(ctx);
  const decision = decideFlavor(
    record.live_os,
    record.live_os_source,
    ctx.discoveryFlavors,
    placeholder,
    await liveOsOverrideFor(ctx),
  );
  // a hub-driven saga keeps its own job id in the marker; a chain that arrived without one names the plan it triggered
  let inventoryPlanId: string | null = null;

  const dispatchDiscovery = async (): Promise<string> => {
    const network = ctx.getKernelNetworkParams
      ? await ctx.getKernelNetworkParams(record, effectiveJobId)
      : NO_KERNEL_NETWORK;
    const kwargs: Record<string, unknown> = {
      arch,
      platform: request.platform,
      device_id: deviceId,
      serial_port: serialPort,
      serial_baud: serialBaud,
      purge_ttys: record.purge_ttys,
      job_id: effectiveJobId,
      kernel_network: network.params,
      kernel_params: record.live_kernel_params,
      flavor: decision.flavor,
      mac: request.mac_address,
      is_placeholder_device: placeholder,
    };
    const script = await recordCall(
      events,
      () => renderer.render_discovery(kwargs),
      'render_discovery',
      kwargs,
      deviceId,
      effectiveJobId,
    );
    ctx.onHandoff?.({
      ...decision,
      kernelNetwork: network.mode,
      kernelIp: kernelIpFromParams(network.params),
      casperParams: network.params.length,
      jobId: effectiveJobId || inventoryPlanId || null,
    });
    return script;
  };

  if (!bootsInstalledOs(record, discoverySlugs)) {
    if (installedOs == null && rescueOs == null && !placeholder && ctx.inventoryAllowed === true) {
      inventoryPlanId = await triggerInventory(ctx, deviceId, effectiveJobId);
    }
    return dispatchDiscovery();
  }

  const kwargs = diskBootKwargs(request, arch, effectiveJobId);
  return recordCall(events, () => renderer.render_disk(kwargs), 'render_disk', kwargs, deviceId, effectiveJobId);
}

async function triggerInventory(ctx: RenderForRecordContext, deviceId: string, jobId: string): Promise<string | null> {
  if (ctx.events) {
    ctx.events.push({ method: 'inventory_trigger', kwargs: { device_id: deviceId, job_id: jobId } });
  }
  if (!ctx.triggerInventoryCollection) return null;
  try {
    return await ctx.triggerInventoryCollection(deviceId, jobId);
  } catch (error) {
    if (ctx.inventoryTriggerLogger) {
      await ctx.inventoryTriggerLogger.warn(
        `Failed to trigger inventory_collection (non-fatal): ${getErrorMessage(error)}`,
        { jobId, deviceId },
      );
    }
    return null;
  }
}

async function recordCall<T>(
  events: RendererCall[] | undefined,
  fn: () => Promise<T>,
  method: RendererCall['method'],
  kwargs: Record<string, unknown>,
  deviceId: string | null,
  jobId: string | null,
): Promise<T> {
  if (events) events.push({ method, kwargs });
  // Logged after the render resolves so a method that throws and falls back is never reported as served.
  const rendered = await fn();
  try {
    // Method + ids only: the custom script carries a deployment_os_token, so neither the script nor kwargs may be logged.
    await logInfo(`iPXE render: ${method} for device ${deviceId ?? 'unknown'}`, {
      jobId: jobId ?? undefined,
      deviceId: deviceId ?? undefined,
    });
  } catch {
    // This is the boot-serve path: a telemetry failure must not stop a machine from booting.
  }
  return rendered;
}
