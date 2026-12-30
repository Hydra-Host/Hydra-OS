import { readFile } from 'node:fs/promises';

import type { DynamicModule, ForwardReference, Type } from '@nestjs/common';
import { isRecord } from '@repo/utils';
import type { DispatchModuleDeps, DispatchModuleOptions } from '../agent/dispatch/dispatch.module.js';

import {
  buildEndpoints,
  getGrpcConfig,
  type AgentServicerDeps,
  type AgentSessionRecorderPort,
  type AgentServicerLogger,
  type AgentServicerLoggerContext,
  type AgentTokenServicePort,
  type AgentUpgradeServicePort,
  type AgentVersionGate,
  type AuthContextBinder,
  type AuthContextPort,
  type AuthInterceptorLogger,
  type ConnectionRegistry,
  type ConnectionRegistryPort,
  type DispatcherConnectionRegistry,
  type DispatcherResultPublisher,
  type DispatchLogger,
  type HostsEntry,
  type PeerAnchorPort,
  type RedisCachePort,
  type ResultPublisherPort,
  type ResultsAdapterPort,
  type SessionHandle,
  type TokenVerifierPort,
  type TraceRelayPort,
  type ZctrlRegistryReaderPort,
  type ZctrlSnapshot,
  type ZoneControllerTopologyEndpoint,
} from '@repo/agent-channel-server';
import { resolveOtlpTracesTarget } from '@repo/telemetry';
import {
  GatewayModule,
  type AuthInterceptorDeps,
  type GatewayInjectToken,
  type GatewayModuleOptions,
} from '../agent/gateway/gateway.module.js';
import {
  buildAgentSessionForwarder,
  buildAgentSessionRecorder,
  type AgentSessionStore,
} from '../agent/session-record/agent-session-record.js';
import { hostsEntriesForPeer } from '../agent/topology-broadcaster/topology-broadcaster.service.js';
import { getUpgradeTrigger } from '../agent/upgrade/agent-upgrade-trigger.js';
import {
  AgentUpgradeService,
  type AgentUpgradeCachePort,
  type RenderAgentYamlFn,
  type UpgradeDeviceServicePort,
  type UpgradeDispatchFn,
  type UpgradeGrpcConfigPort,
  type UpgradeLogger,
  type UpgradeTokenServicePort,
  type UpgradeZctrlRegistryPort,
} from '../agent/upgrade/agent-upgrade.service.js';
import { renderAgentYaml } from '../agent/upgrade/agent-yaml-renderer.js';
import { getAgentAuthConfig } from '../auth/agent-auth.config.js';
import type { AgentTokenService, AuthSubject } from '../auth/agent-token.service.js';
import { buildSessionBootPort, type ReadBootIntent } from '../auth/session-boot.adapter.js';
import type { RedisService } from '../common/redis/redis.service.js';
import { sha256OfFile } from '../common/sha256.js';
import { readAtom, type AtomCache } from '../device-record/atom/atom-fetcher.js';
import { deviceRecordSchema } from '../device-record/device-record.schema.js';
import { buildAgentBundleConfig } from '../hydraos-live/agent-unit-render-startup.service.js';
import { getLeaderConfig } from '../leader-election/leader-election.config.js';
import { logDebug, logError, logInfo, logWarning, type LogContext } from '../logger/logger.service.js';
import { traceRelayEnabled } from '../telemetry/trace-relay-gate.js';
import { deviceRecord } from '../wire/index.js';
import { buildLiveSessionRecorder } from '../zctrl-status/live-contact.recorder.js';
import { getZctrlVersion } from '../zctrl-status/zctrl.config.js';
import { AGENT_PROTO_INCLUDE_DIRS, AGENT_PROTO_PATH } from './agent-proto-path.js';

export const ZCTRL_REGISTRY_READER = Symbol('ZCTRL_REGISTRY_READER');

export const PEER_ANCHOR_RESOLVER = Symbol('PEER_ANCHOR_RESOLVER');

export const AGENT_UPGRADE_SERVICE = Symbol('AGENT_UPGRADE_SERVICE');

function buildAuthInterceptorLogger(): AuthInterceptorLogger {
  return {
    warning: (message: string) => {
      void logWarning(message, { appClassName: 'grpc-auth-interceptor' });
    },
  };
}

function buildAgentServicerLogger(): AgentServicerLogger {
  const forward =
    (emit: (message: string, context?: LogContext) => Promise<void>) =>
    (message: string, ctx?: AgentServicerLoggerContext) => {
      void emit(message, {
        appClassName: ctx?.appClassName,
        jobId: ctx?.jobId,
        appName: ctx?.appName,
        deviceId: ctx?.deviceId,
        traceId: ctx?.traceId,
        spanId: ctx?.spanId,
      });
    };
  return {
    debug: forward(logDebug),
    info: forward(logInfo),
    warning: forward(logWarning),
    error: forward(logError),
  };
}

function buildTraceRelay(): TraceRelayPort {
  return {
    isEnabled: () => traceRelayEnabled(),
    forward: async (otlpTraces) => {
      const target = resolveOtlpTracesTarget();
      if (target === undefined) return;
      const body = new ArrayBuffer(otlpTraces.byteLength);
      new Uint8Array(body).set(otlpTraces);
      const response = await fetch(target.url, {
        method: 'POST',
        headers: { ...target.headers, 'content-type': 'application/x-protobuf' },
        body,
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 200);
        throw new Error(`OTLP traces endpoint returned ${response.status}${detail ? `: ${detail}` : ''}`);
      }
      await response.arrayBuffer().catch(() => undefined);
    },
  };
}

function buildDispatchLogger(): DispatchLogger {
  return {
    debug: (msg, ctx) => {
      void logInfo(msg, { jobId: ctx?.jobId ?? '', appClassName: 'grpc-dispatcher' });
    },
    info: (msg, ctx) => {
      void logInfo(msg, { jobId: ctx?.jobId ?? '', appClassName: 'grpc-dispatcher' });
    },
    warn: (msg, ctx) => {
      void logWarning(msg, { jobId: ctx?.jobId ?? '', appClassName: 'grpc-dispatcher' });
    },
  };
}

function buildNotWiredTokenVerifier(): TokenVerifierPort {
  return {
    verify: async (): Promise<AuthSubject | null> => null,
  };
}

function buildNotWiredAuthContextBinder(): AuthContextBinder {
  return {
    bind: async <T>(_subject: AuthSubject, fn: () => Promise<T>): Promise<T> => fn(),
  };
}

function buildAgentVersionGate(): AgentVersionGate {
  return {
    expectedVersion: () => getZctrlVersion(),
    // Lazy-bind via the upgrade-trigger holder breaks the dispatcher↔upgrade-service DI cycle; AgentUpgradeServiceModule publishes the real upgradeAgent later.
    triggerUpgrade: (args) => {
      const fn = getUpgradeTrigger();
      if (fn === null) {
        void logWarning(
          `dispatcher version-gate: upgrade requested device_id=${args.deviceId} from=${args.currentVersion} to=${args.expectedVersion} — upgrade trigger not yet published`,
          { jobId: args.jobId ?? '', appClassName: 'grpc-dispatcher' },
        );
        return;
      }
      void fn(args).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        void logWarning(
          `dispatcher version-gate: upgradeAgent dispatch failed device_id=${args.deviceId} from=${args.currentVersion} to=${args.expectedVersion}: ${message}`,
          { jobId: args.jobId ?? '', appClassName: 'grpc-dispatcher' },
        );
      });
    },
  };
}

export function adaptZctrlRegistryReader(reader: {
  getAllZctrlHostnames(jobId: string): Promise<readonly string[]>;
  getZctrlRegistrySnapshot(jobId: string): Promise<ZctrlSnapshot>;
}): ZctrlRegistryReaderPort {
  return {
    getAllZctrlHostnames: () => reader.getAllZctrlHostnames(''),
    getZctrlRegistrySnapshot: () => reader.getZctrlRegistrySnapshot(''),
  };
}

function buildSessionAcceptedMessage(args: {
  bridgeId: string;
  topology: readonly { address: string; bridgeId: string }[];
  agentVersion: string;
}): unknown {
  return {
    sessionAccepted: {
      bridgeId: args.bridgeId,
      topology: args.topology,
      agentVersion: args.agentVersion,
    },
  };
}

function buildTopologyUpdateMessage(args: {
  bridges: readonly ZoneControllerTopologyEndpoint[];
  hostsEntries: readonly HostsEntry[];
}): unknown {
  return {
    topologyUpdate: {
      bridges: args.bridges,
      hostsEntries: args.hostsEntries,
    },
  };
}

function buildBundleChunk(args: { data: Uint8Array }): unknown {
  return { data: args.data };
}

export interface AutoCollectionPort {
  maybeEnqueueCollectionOnRegister(deviceId: string, options?: { jobId?: string }): Promise<void>;
}

export interface AgentServicerCollaborators {
  registry: ConnectionRegistryPort;
  publisher: ResultPublisherPort;
  tokenService: AgentTokenServicePort;
  authContext: AuthContextPort;
  zctrlRegistryReader: ZctrlRegistryReaderPort;
  peerAnchorResolver: PeerAnchorPort;
  redisCache: RedisCachePort;
  results: ResultsAdapterPort;
  upgradeService: AgentUpgradeServicePort;
  autoCollection: AutoCollectionPort;
  liveMarkers: LiveMarkerStore;
  isAgentConnected: (deviceId: string) => boolean;
}

export type LiveMarkerStore = Pick<RedisService, 'exists' | 'set'> & AgentSessionStore;

function isLiveMarkerStore(cache: unknown): cache is LiveMarkerStore {
  return (
    isRecord(cache) &&
    typeof cache.exists === 'function' &&
    typeof cache.set === 'function' &&
    typeof cache.hget === 'function' &&
    typeof cache.hset === 'function' &&
    typeof cache.hgetall === 'function'
  );
}

// the redis cache token resolves to the RedisService that also holds the boot markers and the agent sessions
export function liveMarkerStore(cache: unknown): LiveMarkerStore {
  if (isLiveMarkerStore(cache)) return cache;
  throw new Error('the redis cache does not expose the live marker and agent session commands');
}

// the registry token resolves to the ConnectionRegistry; its port type omits the connection check
export function agentConnectionCheck(registry: unknown): (deviceId: string) => boolean {
  if (isRecord(registry) && typeof registry.isConnected === 'function') {
    const isConnected = registry.isConnected;
    return (deviceId) => isConnected.call(registry, deviceId) === true;
  }
  throw new Error('the connection registry does not expose isConnected');
}

function agentSessionRecorder(collaborators: AgentServicerCollaborators): AgentSessionRecorderPort {
  const instanceId = getLeaderConfig().instanceId;
  const record = buildAgentSessionRecorder(collaborators.liveMarkers, instanceId, collaborators.isAgentConnected);
  const { results } = collaborators;
  if (results.enqueueAgentSession === undefined) return record;
  const forward = buildAgentSessionForwarder(results.enqueueAgentSession.bind(results), instanceId);
  return async (event) => {
    await Promise.all([record(event), forward(event)]);
  };
}

export function buildAgentServicerDepsFromInjected(collaborators: AgentServicerCollaborators): AgentServicerDeps {
  const cfg = getAgentAuthConfig();
  return {
    registry: collaborators.registry,
    publisher: collaborators.publisher,
    tokenService: collaborators.tokenService,
    sessionIntegrity: {
      mode: cfg.sessionIntegrityMode,
      recheckS: cfg.sessionRecheckS,
      allowUnboundSessions: cfg.allowUnboundSessions,
    },
    upgradeService: collaborators.upgradeService,
    authContext: collaborators.authContext,
    zctrlRegistryReader: collaborators.zctrlRegistryReader,
    peerAnchorResolver: collaborators.peerAnchorResolver,
    buildEndpoints,
    hostsEntriesForPeer,
    maybeEnqueueCollectionOnRegister: (deviceId) =>
      collaborators.autoCollection.maybeEnqueueCollectionOnRegister(deviceId),
    recordLiveSession: buildLiveSessionRecorder(collaborators.liveMarkers),
    recordAgentSession: agentSessionRecorder(collaborators),
    results: collaborators.results,
    agentVersionConfig: { expectedAgentVersion: getZctrlVersion() },
    grpcConfig: getGrpcConfig(),
    leaderConfig: { instanceId: getLeaderConfig().instanceId },
    bundleConfig: buildAgentBundleConfig(),
    redisCache: collaborators.redisCache,
    readFile: (path: string) => readFile(path),
    logger: buildAgentServicerLogger(),
    traceRelay: buildTraceRelay(),
    buildSessionAcceptedMessage,
    buildTopologyUpdateMessage,
    buildBundleChunk,
  };
}

export interface AgentUpgradeServiceCollaborators {
  cache: AgentUpgradeCachePort;
  dispatch: UpgradeDispatchFn;
  deviceService: UpgradeDeviceServicePort;
  tokenService: UpgradeTokenServicePort;
  zctrlRegistry: UpgradeZctrlRegistryPort;
  grpcConfig?: UpgradeGrpcConfigPort;
  renderAgentYaml?: RenderAgentYamlFn;
  bundleSha256?: () => Promise<string>;
  unitSha256?: () => Promise<string>;
  logger?: UpgradeLogger;
}

export async function sha256OfFileOrEmpty(path: string): Promise<string> {
  try {
    return await sha256OfFile(path);
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

function buildAgentUpgradeLogger(): UpgradeLogger {
  return {
    info: (message, ctx) => {
      void logInfo(message, { jobId: ctx?.jobId ?? '', appClassName: 'agent-upgrade-service' });
    },
    warning: (message, ctx) => {
      void logWarning(message, { jobId: ctx?.jobId ?? '', appClassName: 'agent-upgrade-service' });
    },
  };
}

export function buildAgentUpgradeService(collaborators: AgentUpgradeServiceCollaborators): AgentUpgradeServicePort {
  const bundleCfg = buildAgentBundleConfig();
  const service = new AgentUpgradeService({
    cache: collaborators.cache,
    dispatch: collaborators.dispatch,
    deviceService: collaborators.deviceService,
    tokenService: collaborators.tokenService,
    zctrlRegistry: collaborators.zctrlRegistry,
    grpcConfig: collaborators.grpcConfig ?? getGrpcConfig(),
    renderAgentYaml: collaborators.renderAgentYaml ?? renderAgentYaml,
    bundleSha256: collaborators.bundleSha256 ?? (() => sha256OfFileOrEmpty(bundleCfg.bundlePath)),
    unitSha256: collaborators.unitSha256 ?? (() => sha256OfFileOrEmpty(bundleCfg.unitPath)),
    logger: collaborators.logger ?? buildAgentUpgradeLogger(),
  });
  return {
    upgradeAgent: async (args) => {
      await service.upgradeAgent(args);
    },
  };
}

export function buildAuthInterceptorDepsFromInjected(
  injected: {
    tokenService?: TokenVerifierPort;
    binder?: AuthContextBinder;
    logger?: AuthInterceptorLogger;
  } = {},
): AuthInterceptorDeps {
  return {
    tokenService: injected.tokenService ?? buildNotWiredTokenVerifier(),
    binder: injected.binder ?? buildNotWiredAuthContextBinder(),
    logger: injected.logger ?? buildAuthInterceptorLogger(),
  };
}

export interface GatewayModuleDeps {
  tokenServiceToken: GatewayInjectToken;
  authContextServiceToken: GatewayInjectToken;
  connectionRegistryToken: GatewayInjectToken;
  resultPublisherToken: GatewayInjectToken;
  zctrlRegistryReaderToken: GatewayInjectToken;
  peerAnchorResolverToken: GatewayInjectToken;
  resultsAdapterToken: GatewayInjectToken;
  redisCacheToken: GatewayInjectToken;
  agentUpgradeServiceToken: GatewayInjectToken;
  autoCollectionServiceToken: GatewayInjectToken;
  imports?: Array<Type<unknown> | DynamicModule | Promise<DynamicModule> | ForwardReference>;
}

export function buildGatewayModuleOptions(deps: GatewayModuleDeps): GatewayModuleOptions {
  return {
    imports: deps.imports,
    // Explicit proto location: the package's __dirname-relative default does not survive pnpm-deploy image layouts.
    transportFactoryOptions: { protoPath: AGENT_PROTO_PATH, includeDirs: AGENT_PROTO_INCLUDE_DIRS },
    agentServicerDeps: (
      registry: unknown,
      publisher: unknown,
      tokenService: unknown,
      authContext: unknown,
      zctrlRegistryReader: unknown,
      redisCache: unknown,
      results: unknown,
      upgradeService: unknown,
      autoCollection: unknown,
      peerAnchorResolver: unknown,
    ) =>
      buildAgentServicerDepsFromInjected({
        registry: registry as ConnectionRegistryPort,
        publisher: publisher as ResultPublisherPort,
        tokenService: tokenService as AgentTokenServicePort,
        authContext: authContext as AuthContextPort,
        zctrlRegistryReader: zctrlRegistryReader as ZctrlRegistryReaderPort,
        redisCache: redisCache as RedisCachePort,
        results: results as ResultsAdapterPort,
        upgradeService: upgradeService as AgentUpgradeServicePort,
        autoCollection: autoCollection as AutoCollectionPort,
        peerAnchorResolver: peerAnchorResolver as PeerAnchorPort,
        liveMarkers: liveMarkerStore(redisCache),
        isAgentConnected: agentConnectionCheck(registry),
      }),
    agentServicerDepsInject: [
      deps.connectionRegistryToken,
      deps.resultPublisherToken,
      deps.tokenServiceToken,
      deps.authContextServiceToken,
      deps.zctrlRegistryReaderToken,
      deps.redisCacheToken,
      deps.resultsAdapterToken,
      deps.agentUpgradeServiceToken,
      deps.autoCollectionServiceToken,
      deps.peerAnchorResolverToken,
    ],
    authInterceptorDeps: (tokenService: unknown, binder: unknown): AuthInterceptorDeps =>
      buildAuthInterceptorDepsFromInjected({
        tokenService: tokenService as TokenVerifierPort,
        binder: binder as AuthContextBinder,
      }),
    authInterceptorDepsInject: [deps.tokenServiceToken, deps.authContextServiceToken],
  };
}

export interface DispatchModuleDepsTokens {
  connectionRegistryToken: GatewayInjectToken;
  resultPublisherToken: GatewayInjectToken;
  tokenServiceToken?: GatewayInjectToken;
  deviceRecordCacheToken?: GatewayInjectToken;
  imports?: Array<Type<unknown> | DynamicModule | Promise<DynamicModule> | ForwardReference>;
}

function hasCurrentBoot(tokens: unknown): tokens is Pick<AgentTokenService, 'currentBoot'> {
  return isRecord(tokens) && typeof tokens.currentBoot === 'function';
}

function hasGet(cache: unknown): cache is Pick<AtomCache, 'get'> {
  return isRecord(cache) && typeof cache.get === 'function';
}

function bootIntentReaderOf(cache: unknown): ReadBootIntent | undefined {
  if (cache === undefined) return undefined;
  if (!hasGet(cache)) throw new Error('the device record cache does not expose get for the dispatcher');
  return async (deviceId) => (await readAtom(cache, deviceRecord(deviceId), deviceRecordSchema))?.bootIntent ?? null;
}

function bootPortOf(tokens: unknown, cache: unknown) {
  if (tokens === undefined) return undefined;
  if (!hasCurrentBoot(tokens)) throw new Error('the token service does not expose currentBoot for the dispatcher');
  return buildSessionBootPort(tokens, getAgentAuthConfig(), bootIntentReaderOf(cache));
}

function dispatchInjectOf(deps: DispatchModuleDepsTokens): GatewayInjectToken[] {
  const { connectionRegistryToken, resultPublisherToken, tokenServiceToken, deviceRecordCacheToken } = deps;
  if (tokenServiceToken === undefined) return [connectionRegistryToken, resultPublisherToken];
  if (deviceRecordCacheToken === undefined) return [connectionRegistryToken, resultPublisherToken, tokenServiceToken];
  return [connectionRegistryToken, resultPublisherToken, tokenServiceToken, deviceRecordCacheToken];
}

export function buildDispatchModuleOptions(deps: DispatchModuleDepsTokens): DispatchModuleOptions {
  return {
    imports: deps.imports,
    deps: (registry: unknown, publisher: unknown, tokens?: unknown, cache?: unknown): DispatchModuleDeps => ({
      registry: registry as DispatcherConnectionRegistry,
      publisher: publisher as DispatcherResultPublisher,
      logger: buildDispatchLogger(),
      versionGate: buildAgentVersionGate(),
      bootPort: bootPortOf(tokens, cache),
    }),
    inject: dispatchInjectOf(deps),
  };
}

export { GatewayModule };
export type { AuthInterceptorDeps, ConnectionRegistry, GatewayModuleOptions, SessionHandle };
