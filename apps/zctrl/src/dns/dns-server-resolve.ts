import { isDeviceNetworkSource } from '../common/device-network-source.js';
import type { DropLogLatch } from '../common/drop-log-latch.js';
import { getErrorMessage } from '../common/error-utils.js';

import type { DnsCache } from './cache.js';
import { toDnsLabel } from './dns-label.js';
import type { DnsRecordsLookup } from './dns-records-reader.js';
import type { DnsLogger, ForwardFn } from './dns-server-types.js';
import { type ForwardOptions, type UpstreamAffinity, ForwardError } from './forwarder.js';
import {
  DnsParseError,
  FLAG_QR_RESPONSE,
  QCLASS_IN,
  QTYPE_A,
  QTYPE_AAAA,
  QTYPE_PTR,
  buildAAAAResponse,
  buildAResponse,
  buildEmptyNoError,
  buildNotImplemented,
  buildNotImplementedHeaderOnly,
  buildNxdomain,
  buildPtrResponse,
  buildServfail,
  clampAnswerTtls,
  parseQuery,
  readOpcode,
} from './protocol.js';

const HEADER_LEN = 12;

export { isPrivateIpv4 } from '../common/device-network-source.js';

// Served name: booting machines resolve `brokkr.<domain>`.
export const BOOT_HOST_LABEL = 'brokkr';

export function buildOwnedNames(host: string, ownedDomain = 'lan', hostnames: string[] = []): Set<string> {
  const domain = ownedDomain || 'lan';
  const names = new Set<string>([`${BOOT_HOST_LABEL}.${domain}`]);
  const label = toDnsLabel(host);
  if (label && label !== BOOT_HOST_LABEL) {
    names.add(`${label}.${domain}`);
  }
  for (const h of hostnames) {
    const hLabel = toDnsLabel(h);
    if (hLabel && !names.has(`${hLabel}.${domain}`)) {
      names.add(`${hLabel}.${domain}`);
    }
  }
  return names;
}

export interface ResolveDeps {
  owned: Set<string>;
  authoritativeSuffix: string;
  ttlSeconds: number;
  upstreams: string[];
  timeoutMs: number;
  forward: ForwardFn;
  forwardTcp?: ForwardFn;
  cache?: DnsCache;
  maxTtlSeconds?: number;
  affinity: UpstreamAffinity;
  logger: DnsLogger;
  jobId: string;
  recordsLookup: DnsRecordsLookup | null;
  recordsDomains?: ReadonlySet<string>;
  servedCidrs?: () => readonly string[];
  dropLog?: DropLogLatch;
}

function qnameUnderDomain(qname: string, domains: ReadonlySet<string>): boolean {
  for (const domain of domains) {
    if (qname === domain || qname.endsWith(`.${domain}`)) return true;
  }
  return false;
}

export async function resolveQuery(
  query: Buffer,
  listenIp: string,
  deps: ResolveDeps,
  sourceAddress?: string,
): Promise<Buffer | null> {
  if (sourceAddress !== undefined && !isDeviceNetworkSource(sourceAddress, deps.servedCidrs?.() ?? [])) {
    if (deps.dropLog?.shouldLog(sourceAddress) ?? true) {
      deps.logger.warn(`DNS dropping query from non-device-network source ${sourceAddress}`, { jobId: deps.jobId });
    }
    return null;
  }

  let parsed;
  try {
    parsed = parseQuery(query);
  } catch (error) {
    if (error instanceof DnsParseError) {
      const isResponse = query.length >= HEADER_LEN && (query.readUInt16BE(2) & FLAG_QR_RESPONSE) !== 0;
      if (!isResponse && query.length >= HEADER_LEN && readOpcode(query) !== 0) {
        return buildNotImplementedHeaderOnly(query);
      }
      deps.logger.warn(`DNS malformed query: ${getErrorMessage(error)}`, { jobId: deps.jobId });
      return null;
    }
    throw error;
  }

  const { qname, qtype, qclass, opcode } = parsed;

  if (opcode !== 0) {
    return buildNotImplemented(query);
  }

  if (qclass === QCLASS_IN) {
    if (deps.recordsLookup !== null) {
      const results = deps.recordsLookup.lookup(qname, qtype);
      if (results !== null) {
        const values = results.map((r) => r.value);
        const ttl = Math.min(...results.map((r) => r.ttl ?? deps.ttlSeconds));
        let response: Buffer | null = null;
        if (qtype === QTYPE_A) response = buildAResponse(query, values, ttl);
        else if (qtype === QTYPE_AAAA) response = buildAAAAResponse(query, values, ttl);
        else if (qtype === QTYPE_PTR) response = buildPtrResponse(query, values, ttl);
        if (response !== null) return response;
      } else if (
        deps.recordsLookup.lookup(qname, QTYPE_A) !== null ||
        deps.recordsLookup.lookup(qname, QTYPE_AAAA) !== null ||
        deps.recordsLookup.lookup(qname, QTYPE_PTR) !== null
      ) {
        return buildEmptyNoError(query);
      } else if (
        !deps.owned.has(qname) &&
        deps.recordsDomains !== undefined &&
        qnameUnderDomain(qname, deps.recordsDomains)
      ) {
        return buildNxdomain(query);
      }
    }

    if (deps.owned.has(qname)) {
      if (qtype !== QTYPE_A) return buildEmptyNoError(query);
      return buildAResponse(query, [listenIp], deps.ttlSeconds);
    }

    if (qname.endsWith(deps.authoritativeSuffix)) {
      return buildNxdomain(query);
    }
  }

  const cacheable = qclass === QCLASS_IN;
  const cached = cacheable ? deps.cache?.get(qname, qtype, parsed.txnId) : undefined;
  if (cached) {
    return cached;
  }

  try {
    const forwardOpts: ForwardOptions = {
      upstreams: deps.upstreams,
      timeoutMs: deps.timeoutMs,
      affinity: deps.affinity,
    };
    let upstreamBytes: Buffer;
    let viaUdpFallback = false;
    if (deps.forwardTcp) {
      // TCP first: a reply has to come back on the connection the query opened.
      try {
        upstreamBytes = await deps.forwardTcp(query, forwardOpts);
      } catch (error) {
        if (!(error instanceof ForwardError)) {
          throw error;
        }
        deps.logger.warn(`DNS upstream TCP failed for ${qname}, falling back to UDP: ${getErrorMessage(error)}`, {
          jobId: deps.jobId,
        });
        viaUdpFallback = true;
        upstreamBytes = await deps.forward(query, forwardOpts);
      }
    } else {
      upstreamBytes = await deps.forward(query, forwardOpts);
    }
    const outBytes = clampAnswerTtls(upstreamBytes, { min: 0, max: deps.maxTtlSeconds ?? 0 });
    // A UDP fallback answer reaches only the client that asked; it is never shared through the cache.
    if (cacheable && !viaUdpFallback) deps.cache?.maybeStore(qname, qtype, outBytes);
    return outBytes;
  } catch (error) {
    if (error instanceof ForwardError) {
      deps.logger.warn(`DNS upstream failed for ${qname}: ${getErrorMessage(error)}`, { jobId: deps.jobId });
      return buildServfail(query);
    }
    throw error;
  }
}
