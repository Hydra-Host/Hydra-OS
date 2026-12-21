import type { SolCache, SolCipherFn, SolDeactivateFn, SolLogger, SolPingFn, SolStreamFactory } from './sol.types.js';

export interface SOLServiceDeps {
  cache: SolCache;
  getCipher: SolCipherFn;
  solDeactivateFn: SolDeactivateFn;
  pingFn: SolPingFn;
  streamFactory: SolStreamFactory;
  logger: SolLogger;
  nowFn?: () => number;
}

export interface ScanStreamParams {
  tokens: readonly string[];
  stream: AsyncIterable<Buffer>;
  timeout: number;
  signal?: AbortSignal;
  onReady?: () => void;
}

export interface ProbeForTokensParams {
  ipAddress: string;
  username: string;
  password: string;
  tokens: string[];
  timeout: number | string;
  port?: unknown;
  deviceId?: unknown;
  signal?: AbortSignal;
  onReady?: () => void;
}

export interface DeactivateSessionParams {
  ipAddress: string;
  username: string;
  password: string;
  port?: unknown;
  deviceId?: unknown;
}

export interface MonitorSessionParams {
  planId: string;
  ipAddress: string;
  username: string;
  password: string;
  port?: unknown;
  timeout?: unknown;
  passStrings?: unknown;
  failStrings?: unknown;
  deviceId?: unknown;
}
