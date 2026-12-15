import { REDFISH_PROBE_COORDINATES_MAX } from '../redfish/bmc-coordinates.js';
import { IPMI_PING_ATTEMPTS, IPMI_PING_BACKOFF_SECONDS } from './network-scan-constants';
import type { NetworkConfig } from './network.config';
import { tryParseCidr } from './scan-cidr';

const PROBE_BUDGET_CAP_MS = 60_000;

export function discoveryTimeoutSeconds(mask: number, base: number): number | null {
  if (mask <= 16) return null;
  if (mask < 22) return base * 8;
  if (mask < 24) return base * 2;
  return base;
}

// the wall-clock bound the scan step publishes as its deadline; null when the subnet cannot be scanned
export function computeScanBudgetMs(subnet: string, config: NetworkConfig): number | null {
  const parsed = tryParseCidr(subnet);
  if (parsed === null) return null;
  const discoverySeconds = discoveryTimeoutSeconds(parsed.prefix, config.defaultScanTimeout);
  if (discoverySeconds === null) return null;
  const hostBits = (parsed.family === 4 ? 32 : 128) - parsed.prefix;
  const batches = Math.ceil(2 ** hostBits / config.maxConcurrentScans);
  const ipmiWorstMs =
    IPMI_PING_ATTEMPTS * config.ipmiTimeoutMs + (IPMI_PING_ATTEMPTS - 1) * IPMI_PING_BACKOFF_SECONDS * 1000;
  const redfishWorstMs = REDFISH_PROBE_COORDINATES_MAX * config.redfishTimeoutMs;
  // the IPMI and Redfish batches run in parallel, so the slower family bounds each batch
  const probeMs = Math.min(PROBE_BUDGET_CAP_MS, batches * Math.max(ipmiWorstMs, redfishWorstMs));
  return discoverySeconds * 1000 + probeMs;
}
