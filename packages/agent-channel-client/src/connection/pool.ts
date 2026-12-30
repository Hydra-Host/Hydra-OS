import { readFileSync } from 'node:fs';

import { createClient, type Client } from '@connectrpc/connect';
import {
  createGrpcTransport,
  Http2SessionManager,
  type GrpcTransportOptions,
  type Http2SessionOptions,
} from '@connectrpc/connect-node';

import { getErrorMessage } from '@repo/utils';
import type { AgentConfig } from '../config';
import { AgentService } from '../gen/brokkr/agent/v1/agent_pb';
import { makeLogger } from '../logger';
import { bearerTokenInterceptor } from './auth-interceptor';
import type { BearerTokenSource } from './credential';
import { closeServerEndedStreams } from './server-ended-streams';
const logger = makeLogger('pool');

export type AgentServiceClient = Client<typeof AgentService>;

export interface TransportPool {
  getClient(zctrlAddress: string): AgentServiceClient;
  removeZctrl(zctrlAddress: string): void;
  listAddresses(): string[];
}

function tryReadPem(path: string, role: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch (error) {
    logger.warn('gRPC TLS material not readable, proceeding without it', {
      role,
      path,
      err: getErrorMessage(error),
    });
    return undefined;
  }
}

export function readTlsMaterial(config: Pick<AgentConfig, 'tls'>): {
  ca: Buffer | undefined;
  rejectUnauthorized: boolean;
} {
  const caPath = config.tls.ca_bundle_path;
  const rejectUnauthorized = config.tls.reject_unauthorized;
  if (!rejectUnauthorized) {
    logger.warn(
      'TLS certificate verification is DISABLED (tls.reject_unauthorized=false); bearer tokens are exposed to an active MITM — dev/fixture use only',
      { setting: 'tls.reject_unauthorized' },
    );
  }
  return {
    ca: caPath !== undefined ? tryReadPem(caPath, 'ca') : undefined,
    rejectUnauthorized,
  };
}

export type TransportFactory = (
  baseUrl: string,
  tlsMaterial: ReturnType<typeof readTlsMaterial>,
) => GrpcTransportOptions;

function defaultTransportFactory(
  baseUrl: string,
  tlsMaterial: ReturnType<typeof readTlsMaterial>,
): GrpcTransportOptions {
  return {
    baseUrl,
    nodeOptions: {
      ca: tlsMaterial.ca,
      rejectUnauthorized: tlsMaterial.rejectUnauthorized,
    },
  };
}

interface PoolEntry {
  client: AgentServiceClient;
}

// connect-node's HTTP/2 keepalive knobs, named after their gRPC-core equivalents in the agent config
// (keepalive_time_ms / keepalive_timeout_ms / keepalive_permit_without_calls).
export function http2KeepaliveOptions(
  config: Pick<AgentConfig, 'agent'>,
): Required<Pick<GrpcTransportOptions, 'pingIntervalMs' | 'pingTimeoutMs' | 'pingIdleConnection'>> {
  return {
    pingIntervalMs: config.agent.keepalive_interval_ms,
    pingTimeoutMs: config.agent.keepalive_timeout_ms,
    pingIdleConnection: config.agent.keepalive_without_calls,
  };
}

// Every Http2SessionOptions key is required here, so a connect-node addition fails to compile until threaded.
type SessionOptionPick = { [K in keyof Required<Http2SessionOptions>]: GrpcTransportOptions[K] };

function sessionOptionsFrom(opts: GrpcTransportOptions): Http2SessionOptions {
  const picked: SessionOptionPick = {
    pingIntervalMs: opts.pingIntervalMs,
    pingTimeoutMs: opts.pingTimeoutMs,
    pingIdleConnection: opts.pingIdleConnection,
    idleConnectionTimeoutMs: opts.idleConnectionTimeoutMs,
    connectTimeoutMs: opts.connectTimeoutMs,
  };
  return Object.fromEntries(Object.entries(picked).filter(([, value]) => value !== undefined)) as Http2SessionOptions;
}

// A supplied sessionManager makes connect ignore nodeOptions and the ping knobs, so build it from them.
function withServerEndedStreamsClosed(opts: GrpcTransportOptions): Pick<GrpcTransportOptions, 'sessionManager'> {
  const manager =
    opts.sessionManager ?? new Http2SessionManager(opts.baseUrl, sessionOptionsFrom(opts), opts.nodeOptions);
  return { sessionManager: closeServerEndedStreams(manager) };
}

export function createTransportPool(
  config: AgentConfig,
  credentials: BearerTokenSource,
  transportFactory: TransportFactory = defaultTransportFactory,
): TransportPool {
  const entries = new Map<string, PoolEntry>();
  const tlsMaterial = readTlsMaterial(config);
  const keepalive = http2KeepaliveOptions(config);
  if (config.insecure) {
    logger.warn(
      'Transport pool running in INSECURE plaintext-h2c mode (insecure=true); bearer tokens are transmitted unencrypted — dev/fixture use only',
      { setting: 'insecure' },
    );
  }

  return {
    getClient(zctrlAddress: string): AgentServiceClient {
      let entry = entries.get(zctrlAddress);
      if (!entry) {
        logger.debug('creating gRPC transport', { address: zctrlAddress });
        // Keepalive is pool policy; a factory may still override it per transport.
        const transportOpts: GrpcTransportOptions = { ...keepalive, ...transportFactory(zctrlAddress, tlsMaterial) };
        const transport = createGrpcTransport({
          ...transportOpts,
          ...withServerEndedStreamsClosed(transportOpts),
          interceptors: [bearerTokenInterceptor(credentials), ...(transportOpts.interceptors ?? [])],
        });
        const client = createClient(AgentService, transport);
        entry = { client };
        entries.set(zctrlAddress, entry);
      }
      return entry.client;
    },

    removeZctrl(zctrlAddress: string): void {
      if (entries.delete(zctrlAddress)) {
        logger.debug('removed gRPC transport from pool', { address: zctrlAddress });
      }
    },

    listAddresses(): string[] {
      return [...entries.keys()];
    },
  };
}

// Shares `primary`'s address set but mints its own transports, keeping log/trace RPCs off the
// OpenSession connection (a ReportLogs burst trips HTTP/2 flood protection; the GOAWAY kills the session).
export function createSiblingTransportPool(
  primary: TransportPool,
  config: AgentConfig,
  credentials: BearerTokenSource,
  transportFactory: TransportFactory = defaultTransportFactory,
): TransportPool {
  const own = createTransportPool(config, credentials, transportFactory);
  return {
    getClient: (zctrlAddress: string): AgentServiceClient => own.getClient(zctrlAddress),
    removeZctrl: (zctrlAddress: string): void => own.removeZctrl(zctrlAddress),
    listAddresses: (): string[] => primary.listAddresses(),
  };
}
