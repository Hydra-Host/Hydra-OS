import type * as dgram from 'node:dgram';

import { logError, logInfo, logWarning } from '../logger/logger.service.js';

import type { DnsPrefixOverrideAtomValue } from './dns-atom-value.schema.js';
import type { DnsConfigSource } from './dns-config-source.port.js';
import type { DnsRecordsLookup } from './dns-records-reader.js';
import type { DnsConfig } from './dns.config.js';
import type { ForwardOptions } from './forwarder.js';
import type { InterfaceIp } from './interfaces.js';
import type { TcpServer } from './tcp-listener.js';

export interface DnsLogger {
  info(message: string, context: { jobId: string }): void;
  warn(message: string, context: { jobId: string }): void;
  error(message: string, context: { jobId: string }): void;
}

export type ForwardFn = (query: Buffer, opts: ForwardOptions) => Promise<Buffer>;

export type ListInterfacesFn = () => InterfaceIp[];

export interface DnsRecordsReadResult {
  lookup: DnsRecordsLookup;
  domains: ReadonlySet<string>;
}

export interface DnsServerDeps {
  config: DnsConfig;
  listInterfaces?: ListInterfacesFn;
  listServedCidrs?: () => readonly string[];
  forward?: ForwardFn;
  forwardTcp?: ForwardFn;
  hostname?: () => string;
  createSocket?: () => dgram.Socket;
  createTcpServer?: () => TcpServer;
  logger?: DnsLogger;
  configReader?: DnsConfigSource;
  readRecords?: (jobId: string) => Promise<DnsRecordsReadResult | null>;
  onPrefixOverrides?: (overrides: ReadonlyMap<string, DnsPrefixOverrideAtomValue>) => void;
  onStop?: () => void | Promise<void>;
}

export function defaultLogger(): DnsLogger {
  return {
    info: (message, context) => void logInfo(message, context),
    warn: (message, context) => void logWarning(message, context),
    error: (message, context) => void logError(message, context),
  };
}
