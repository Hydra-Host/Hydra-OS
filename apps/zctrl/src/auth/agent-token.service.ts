import { randomBytes, randomUUID } from 'node:crypto';
import { getErrorMessage } from '../common/error-utils';

import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import {
  type AgentTokenServicePort,
  type AuthSubject,
  type BootBinding,
  type BootstrapExchangePort,
  type BootstrapSubject,
  type DeviceCredentialMsg,
  decideRefusal,
  NO_BOOT_BINDING,
  type SessionIntegrityMode,
  type SessionTokenState,
} from '@repo/agent-channel-server';
import { sleep } from '@repo/utils';

import { RedisConnectionError, RedisOperationError } from '../common/redis/redis-client';

import { ContextLogger } from '../logger/logger.service';

import { type AgentAuthConfig, getAgentAuthConfig } from './agent-auth.config';
import {
  AGENT_TOKEN_BOOTSTRAP_PREFIX,
  AGENT_TOKEN_DEVICE_PREFIX,
  AGENT_TOKEN_DISCOVERY_PREFIX,
  bootstrapKey,
  deviceKey,
  discoveryKey,
  hashKey,
  hashPayloadSchema,
  hashToken,
  indexedHashSchema,
  parseTokenPayload,
  type RenewableKind,
  renewableKindSchema,
  type ReusePayload,
  reusePayloadSchema,
  serializeTokenPayload,
  type TokenHashPayload,
} from './agent-token-codec';

export interface AgentTokenCache {
  delete(key: string, jobId?: string): Promise<number>;
  secretSet(key: string, value: string, ttl?: number | null, jobId?: string): Promise<unknown>;
  secretGet(key: string, jobId?: string): Promise<string | null>;
  secretGetDel(key: string, jobId?: string): Promise<string | null>;
  acquireLock(
    lockKey: string,
    timeout?: number,
    jobId?: string,
    holderInfo?: Readonly<Record<string, string>>,
  ): Promise<string | null>;
  releaseLock(lockKey: string, token: string, jobId?: string): Promise<boolean>;
  scan?(pattern: string, jobId?: string): Promise<string[]>;
}

// Subject shapes moved to the shared agent-channel package (the auth interceptor consumes them); re-exported for app consumers.
export type { AuthSubject, BootstrapSubject, DeviceSubject, DiscoverySubject } from '@repo/agent-channel-server';

export class AgentTokenMintContentionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentTokenMintContentionError';
  }
}

export class AgentTokenRevokedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentTokenRevokedError';
  }
}

export const REVOKED_AT_ZONE_KEY = 'agent-token:revoked-at:zone';

export function revokedAtDeviceKey(deviceId: string): string {
  return `agent-token:revoked-at:device:${deviceId}`;
}

const revokedAtSchema = z.coerce.number().int().positive();

export interface AgentTokenServiceOptions {
  cancelSessions?: (deviceId: string) => Promise<number>;
  cancelAllSessions?: () => Promise<number>;
  tokenBytes?: number;
  discoveryTtlS?: number;
  deviceTtlS?: number;
  deviceMaxLifetimeS?: number;
  sessionIntegrityMode?: SessionIntegrityMode;
  bootstrapTtlS?: number;
  mintLockTimeoutS?: number;
  mintPollIntervalS?: number;
  mintPollIterations?: number;
}

function nowS(): number {
  return Math.floor(Date.now() / 1000);
}

function bootstrapLockKey(grants: RenewableKind, subjectId: string): string {
  return `agent-token:mint:bootstrap:${grants}:${subjectId}`;
}

interface ZoneRevokeTarget {
  prefix: string;
  lockOf: (rest: string) => { lockKey: string; label: string } | null;
}

export interface AgentRevokeResult {
  revokedTokens: number;
  cancelledSessions: number;
}

export interface BootstrapBinding {
  peerIp: string;
  planId: string | null;
}

export interface CurrentBoot {
  bootId: string | null;
  planId: string | null;
  revoked: boolean;
}

export interface BootstrapMint {
  token: string;
  bootId: string;
}

type StoredBinding = Pick<ReusePayload, 'boot_id' | 'peer_ip' | 'plan_id'>;

function bindingOf(payload: StoredBinding): BootBinding {
  return { bootId: payload.boot_id ?? null, peerIp: payload.peer_ip ?? null, planId: payload.plan_id ?? null };
}

function bindingFields(binding: BootBinding): Required<StoredBinding> {
  return { boot_id: binding.bootId, peer_ip: binding.peerIp, plan_id: binding.planId };
}

export type { RenewableKind } from './agent-token-codec';

interface TokenClass {
  kind: RenewableKind;
  idField: 'device_id' | 'discovery_id';
  ttlS: number;
  carriesExpiry: boolean;
  indexKey(id: string): string;
  lockKey(id: string): string;
}

const NO_POLL = async (): Promise<null> => null;

function isTransientRotateError(error: unknown): boolean {
  return (
    error instanceof AgentTokenMintContentionError ||
    error instanceof RedisConnectionError ||
    error instanceof RedisOperationError
  );
}

@Injectable()
export class AgentTokenService implements AgentTokenServicePort {
  private readonly cache: AgentTokenCache;
  private readonly tokenBytes: number;
  private readonly bootstrapTtlS: number;
  private readonly deviceMaxLifetimeS: number;
  private readonly sessionIntegrityMode: SessionIntegrityMode;
  private readonly cancelSessions: ((deviceId: string) => Promise<number>) | undefined;
  private readonly cancelAllSessions: (() => Promise<number>) | undefined;
  private readonly consumedBootstrapIssuedAt = new Map<string, number>();
  private readonly mintLockTimeoutS: number;
  private readonly mintPollIntervalS: number;
  private readonly mintPollIterations: number;
  private readonly classes: Readonly<Record<RenewableKind, TokenClass>>;

  constructor(
    cache: AgentTokenCache,
    private readonly logger: ContextLogger,
    options?: AgentTokenServiceOptions,
    config?: AgentAuthConfig,
  ) {
    const cfg = config ?? getAgentAuthConfig();
    this.cache = cache;
    this.tokenBytes = options?.tokenBytes || cfg.tokenBytes;
    this.bootstrapTtlS = options?.bootstrapTtlS || cfg.bootstrapTtlS;
    this.deviceMaxLifetimeS = options?.deviceMaxLifetimeS || cfg.deviceMaxLifetimeS;
    this.sessionIntegrityMode = options?.sessionIntegrityMode ?? cfg.sessionIntegrityMode;
    this.cancelSessions = options?.cancelSessions;
    this.cancelAllSessions = options?.cancelAllSessions;
    this.mintLockTimeoutS = options?.mintLockTimeoutS ?? 10.0;
    this.mintPollIntervalS = options?.mintPollIntervalS ?? 0.1;
    this.mintPollIterations = options?.mintPollIterations ?? 20;
    this.classes = {
      device: {
        kind: 'device',
        idField: 'device_id',
        ttlS: options?.deviceTtlS || cfg.deviceTtlS,
        carriesExpiry: false,
        indexKey: deviceKey,
        lockKey: (id) => `agent-token:mint:${id}`,
      },
      discovery: {
        kind: 'discovery',
        idField: 'discovery_id',
        ttlS: options?.discoveryTtlS || cfg.discoveryTtlS,
        carriesExpiry: true,
        indexKey: discoveryKey,
        lockKey: (id) => `agent-token:mint:discovery:${id}`,
      },
    };
  }

  get deviceTtlS(): number {
    return this.classes.device.ttlS;
  }

  readonly bootstrapExchange: BootstrapExchangePort = {
    consumeBootstrapHash: (tokenHash) => this.consumeBootstrapHash(tokenHash),
    rotate: (kind, subjectId, binding) => this.rotate(kind, subjectId, '', binding),
    isTransientRotateError,
  };

  async mintDevice(deviceId: string, jobId = ''): Promise<string> {
    return this.mint(this.classes.device, deviceId, jobId);
  }

  async mintDiscovery(discoveryId: string, jobId = ''): Promise<string> {
    return this.mint(this.classes.discovery, discoveryId, jobId);
  }

  async mintOrReuseDevice(deviceId: string, jobId = ''): Promise<string> {
    return this.mintOrReuse(this.classes.device, deviceId, jobId);
  }

  // reuse only: a device with no live token, or one past its lifetime, gets null and nothing is minted.
  async reuseDevice(deviceId: string, jobId = ''): Promise<string | null> {
    const cls = this.classes.device;
    return this.withLock<string | null>(
      cls.lockKey(deviceId),
      `${cls.idField}=${deviceId}`,
      jobId,
      () => this.peekReuse(cls, deviceId, jobId),
      () => this.tryReuse(cls, deviceId, jobId),
    );
  }

  async mintOrReuseDiscovery(discoveryId: string, jobId = ''): Promise<string> {
    return this.mintOrReuse(this.classes.discovery, discoveryId, jobId);
  }

  async slideDeviceTtl(deviceId: string, jobId = ''): Promise<boolean> {
    const cls = this.classes.device;
    return this.withLock(
      cls.lockKey(deviceId),
      `${cls.idField}=${deviceId}`,
      jobId,
      // While contended, only an index that disappeared is an answer; a live one waits for the lock to slide it.
      async () => ((await this.peekReuse(cls, deviceId, jobId)) === null ? false : null),
      async () => (await this.tryReuse(cls, deviceId, jobId)) !== null,
    );
  }

  async rotate(
    kind: RenewableKind,
    subjectId: string,
    jobId = '',
    binding: BootBinding | null = null,
  ): Promise<DeviceCredentialMsg> {
    const cls = this.classes[kind];
    const consumedKey = bootstrapKey(kind, subjectId);
    const token = await this.withLock(
      cls.lockKey(subjectId),
      `${cls.idField}=${subjectId}`,
      jobId,
      NO_POLL,
      async () => {
        if (binding !== null) await this.assertConsumedBootstrapNotRevoked(kind, subjectId, consumedKey, jobId);
        const carried = binding ?? (await this.readBinding(cls, subjectId, jobId));
        await this.revokeIndexed(cls.indexKey(subjectId), jobId);
        const minted = await this.mint(cls, subjectId, jobId, carried);
        this.consumedBootstrapIssuedAt.delete(consumedKey);
        return minted;
      },
    );
    if (kind === 'device') await this.endSessionsAfterRotate(subjectId, jobId);
    return { token, expiresInS: cls.ttlS };
  }

  private async assertConsumedBootstrapNotRevoked(
    kind: RenewableKind,
    subjectId: string,
    consumedKey: string,
    jobId: string,
  ): Promise<void> {
    const consumedAt = this.consumedBootstrapIssuedAt.get(consumedKey);
    if (consumedAt === undefined) return;
    const revokedAt = await this.revokedAt(kind, subjectId, jobId);
    if (revokedAt === null || consumedAt > revokedAt) return;
    this.consumedBootstrapIssuedAt.delete(consumedKey);
    throw new AgentTokenRevokedError(
      `agent-token: bootstrap token for ${kind} ${subjectId} was issued before a revoke; refusing to mint`,
    );
  }

  // Enforce logs only when a session was actually ended; a bootstrap exchange with no session stays quiet.
  private async endSessionsAfterRotate(deviceId: string, jobId: string): Promise<void> {
    const detail = `device_id=${deviceId} cause=rotate`;
    const decision = decideRefusal(this.sessionIntegrityMode, 'token_gone', detail);
    if (!decision.refuse) {
      if (decision.line !== null) void this.logger.warning(decision.line, { jobId });
      return;
    }
    const count = await this.cancelSessionsOf(deviceId, jobId);
    if (count === 0) return;
    const line = decideRefusal(this.sessionIntegrityMode, 'token_gone', `${detail} sessions=${count}`).line;
    if (line !== null) void this.logger.warning(line, { jobId });
  }

  private async cancelSessionsOf(deviceId: string, jobId: string): Promise<number> {
    if (this.cancelSessions === undefined) return 0;
    try {
      return await this.cancelSessions(deviceId);
    } catch (error) {
      void this.logger.error(`agent-token session cancel failed device_id=${deviceId}: ${getErrorMessage(error)}`, {
        jobId,
      });
      return 0;
    }
  }

  private async cancelEverySession(jobId: string): Promise<number> {
    if (this.cancelAllSessions === undefined) return 0;
    try {
      return await this.cancelAllSessions();
    } catch (error) {
      void this.logger.error(`agent-token zone session cancel failed: ${getErrorMessage(error)}`, { jobId });
      return 0;
    }
  }

  async revoke(kind: RenewableKind, subjectId: string, jobId = ''): Promise<void> {
    if (kind === 'device') {
      await this.revokeDevice(subjectId, jobId);
      return;
    }
    await this.revokeSubject(kind, subjectId, jobId);
  }

  private async revokeSubject(
    kind: RenewableKind,
    subjectId: string,
    jobId: string,
  ): Promise<{ revoked: boolean; cancelledSessions: number }> {
    const cls = this.classes[kind];
    const revoked = await this.withLock(
      cls.lockKey(subjectId),
      `${cls.idField}=${subjectId}`,
      jobId,
      NO_POLL,
      async () => {
        if (kind === 'device') {
          await this.cache.secretSet(revokedAtDeviceKey(subjectId), String(nowS()), cls.ttlS, jobId);
        }
        return this.revokeIndexed(cls.indexKey(subjectId), jobId);
      },
    );
    const cancelledSessions = kind === 'device' ? await this.cancelSessionsOf(subjectId, jobId) : 0;
    return { revoked, cancelledSessions };
  }

  async revokeDevice(deviceId: string, jobId = ''): Promise<AgentRevokeResult> {
    const device = await this.revokeSubject('device', deviceId, jobId);
    const bootstrapRevoked = await this.withLock(
      bootstrapLockKey('device', deviceId),
      `bootstrap_device_id=${deviceId}`,
      jobId,
      NO_POLL,
      () => this.revokeIndexed(bootstrapKey('device', deviceId), jobId),
    );
    return {
      revokedTokens: Number(device.revoked) + Number(bootstrapRevoked),
      cancelledSessions: device.cancelledSessions,
    };
  }

  async revokeAllDevices(jobId = ''): Promise<AgentRevokeResult> {
    const cache = this.cache;
    if (cache.scan === undefined)
      throw new Error('agent-token: the cache cannot scan, so a zone revoke is not possible');
    await cache.secretSet(REVOKED_AT_ZONE_KEY, String(nowS()), this.classes.device.ttlS, jobId);
    let revokedTokens = 0;
    for (const { prefix, lockOf } of this.zoneRevokeTargets()) {
      for (const key of await cache.scan(`${prefix}*`, jobId)) {
        const lock = lockOf(key.slice(prefix.length));
        if (lock === null) continue;
        if (await this.withLock(lock.lockKey, lock.label, jobId, NO_POLL, () => this.revokeIndexed(key, jobId))) {
          revokedTokens += 1;
        }
      }
    }
    return { revokedTokens, cancelledSessions: await this.cancelEverySession(jobId) };
  }

  private zoneRevokeTargets(): ZoneRevokeTarget[] {
    const { device, discovery } = this.classes;
    return [
      {
        prefix: AGENT_TOKEN_DEVICE_PREFIX,
        lockOf: (id) => ({ lockKey: device.lockKey(id), label: `${device.idField}=${id}` }),
      },
      {
        prefix: AGENT_TOKEN_DISCOVERY_PREFIX,
        lockOf: (id) => ({ lockKey: discovery.lockKey(id), label: `${discovery.idField}=${id}` }),
      },
      {
        prefix: AGENT_TOKEN_BOOTSTRAP_PREFIX,
        lockOf: (rest) => {
          const split = rest.indexOf(':');
          if (split < 0) return null;
          const grants = renewableKindSchema.safeParse(rest.slice(0, split));
          if (!grants.success) return null;
          const id = rest.slice(split + 1);
          return { lockKey: bootstrapLockKey(grants.data, id), label: `bootstrap_${grants.data}_id=${id}` };
        },
      },
    ];
  }

  async revokedAt(kind: RenewableKind, subjectId: string, jobId = ''): Promise<number | null> {
    const keys = kind === 'device' ? [revokedAtDeviceKey(subjectId), REVOKED_AT_ZONE_KEY] : [REVOKED_AT_ZONE_KEY];
    let latest: number | null = null;
    for (const key of keys) {
      const raw = await this.cache.secretGet(key, jobId);
      if (raw === null) continue;
      const parsed = revokedAtSchema.safeParse(raw);
      if (parsed.success && (latest === null || parsed.data > latest)) latest = parsed.data;
    }
    return latest;
  }

  async sessionTokenState(subject: AuthSubject, jobId = ''): Promise<SessionTokenState> {
    if (subject.kind !== 'device' && subject.kind !== 'discovery') return 'live';
    const cls = this.classes[subject.kind];
    const id = subject.kind === 'device' ? subject.deviceId : subject.discoveryId;
    const revokedAt = await this.revokedAt(cls.kind, id, jobId);
    if (revokedAt !== null && revokedAt >= subject.issuedAt) return 'revoked';
    const record = await this.readLiveRecord(cls, id, jobId);
    if (record === null) return 'gone';
    const { indexed, stored } = record;
    if (subject.kind === 'discovery') return 'live';
    if (stored.issued_at !== subject.issuedAt || (indexed.boot_id ?? null) !== subject.bootId) return 'gone';
    return this.lifetimeExceeded(cls, subject.issuedAt) ? 'expired' : 'live';
  }

  async currentBoot(deviceId: string, jobId = ''): Promise<CurrentBoot | null> {
    const cls = this.classes.device;
    const revokedAt = await this.revokedAt('device', deviceId, jobId);
    const record = await this.readLiveRecord(cls, deviceId, jobId);
    if (record === null) {
      return revokedAt === null ? null : { bootId: null, planId: null, revoked: true };
    }
    const { indexed, stored } = record;
    if (revokedAt !== null && stored.issued_at <= revokedAt) return { bootId: null, planId: null, revoked: true };
    const { bootId, planId } = bindingOf(indexed);
    return { bootId, planId, revoked: false };
  }

  async mintBootstrap(
    grants: RenewableKind,
    subjectId: string,
    binding: BootstrapBinding,
    jobId = '',
  ): Promise<BootstrapMint> {
    const indexKey = bootstrapKey(grants, subjectId);
    const label = `bootstrap_${this.classes[grants].idField}=${subjectId}`;
    return this.withLock(bootstrapLockKey(grants, subjectId), label, jobId, NO_POLL, async () => {
      await this.revokeIndexed(indexKey, jobId);
      const token = randomBytes(this.tokenBytes).toString('hex');
      const tokenHash = hashToken(token);
      const bootId = randomUUID();
      const issuedAt = nowS();
      const expiresAt = issuedAt + this.bootstrapTtlS;
      const hashPayload = serializeTokenPayload({
        kind: 'bootstrap',
        grants,
        subject_id: subjectId,
        issued_at: issuedAt,
        expires_at: expiresAt,
        ...bindingFields({ bootId, peerIp: binding.peerIp || null, planId: binding.planId }),
      });
      const indexPayload = serializeTokenPayload({ hash: tokenHash, issued_at: issuedAt, expires_at: expiresAt });
      await this.writeIndexed(tokenHash, hashPayload, indexKey, indexPayload, this.bootstrapTtlS, label, jobId);
      void this.logger.info(
        `agent-token bootstrap bound ${label} boot_id=${bootId} peer_ip=${binding.peerIp || 'none'} plan_id=${binding.planId ?? 'none'}`,
        { jobId },
      );
      return { token, bootId };
    });
  }

  async consumeBootstrap(token: string, jobId = ''): Promise<BootstrapSubject | null> {
    if (!token) return null;
    return this.consumeBootstrapHash(hashToken(token), jobId);
  }

  // GET first so a non-bootstrap hash is never deleted; GETDEL stays the single-use guarantee.
  async consumeBootstrapHash(tokenHash: string, jobId = ''): Promise<BootstrapSubject | null> {
    const key = hashKey(tokenHash);
    try {
      const peeked = await this.cache.secretGet(key, jobId);
      if (peeked === null || this.toBootstrap(peeked, tokenHash) === null) return null;
      const raw = await this.cache.secretGetDel(key, jobId);
      const consumed = raw === null ? null : this.toBootstrap(raw, tokenHash);
      if (consumed !== null)
        this.consumedBootstrapIssuedAt.set(bootstrapKey(consumed.grants, consumed.subjectId), consumed.issuedAt);
      return consumed;
    } catch (error) {
      void this.logger.warning(
        `agent-token bootstrap consume failed hash=${tokenHash.slice(0, 12)}...: ${getErrorMessage(error)}`,
        { jobId },
      );
      return null;
    }
  }

  private toBootstrap(raw: string, tokenHash: string): BootstrapSubject | null {
    const subject = this.toSubject(raw, tokenHash);
    return subject?.kind === 'bootstrap' ? subject : null;
  }

  async verify(token: string, jobId = ''): Promise<AuthSubject | null> {
    if (!token) return null;
    const tokenHash = hashToken(token);
    let raw: string | null;
    try {
      raw = await this.cache.secretGet(hashKey(tokenHash), jobId);
    } catch {
      return null;
    }
    if (raw === null) return null;
    return this.toSubject(raw, tokenHash);
  }

  private toSubject(raw: string, tokenHash: string): AuthSubject | null {
    const payload = parseTokenPayload(raw, hashPayloadSchema);
    if (payload === null) return null;
    switch (payload.kind) {
      case 'device':
        if (
          this.lifetimeExceeded(this.classes.device, payload.issued_at) &&
          decideRefusal(this.sessionIntegrityMode, 'token_lifetime', '').refuse
        ) {
          return null;
        }
        return { kind: 'device', deviceId: payload.device_id, issuedAt: payload.issued_at, ...bindingOf(payload) };
      case 'discovery':
        if (payload.expires_at <= nowS()) return null;
        return {
          kind: 'discovery',
          discoveryId: payload.discovery_id,
          issuedAt: payload.issued_at,
          expiresAt: payload.expires_at,
          ...bindingOf(payload),
        };
      case 'bootstrap':
        if (payload.expires_at <= nowS()) return null;
        return {
          kind: 'bootstrap',
          grants: payload.grants,
          subjectId: payload.subject_id,
          tokenHash,
          issuedAt: payload.issued_at,
          expiresAt: payload.expires_at,
          ...bindingOf(payload),
        };
    }
  }

  private lifetimeExceeded(cls: TokenClass, issuedAt: number): boolean {
    return cls.kind === 'device' && issuedAt + this.deviceMaxLifetimeS <= nowS();
  }

  private hashPayload(cls: TokenClass, id: string, issuedAt: number, expiresAt: number, binding: BootBinding): string {
    const base = { kind: cls.kind, [cls.idField]: id, issued_at: issuedAt, ...bindingFields(binding) };
    return serializeTokenPayload(cls.carriesExpiry ? { ...base, expires_at: expiresAt } : base);
  }

  private reusePayload(
    cls: TokenClass,
    token: string,
    tokenHash: string,
    issuedAt: number,
    expiresAt: number,
    binding: BootBinding,
  ): string {
    const base = { token, hash: tokenHash, issued_at: issuedAt, ...bindingFields(binding) };
    return serializeTokenPayload(cls.carriesExpiry ? { ...base, expires_at: expiresAt } : base);
  }

  private async mint(
    cls: TokenClass,
    id: string,
    jobId: string,
    binding: BootBinding = NO_BOOT_BINDING,
  ): Promise<string> {
    const token = randomBytes(this.tokenBytes).toString('hex');
    const tokenHash = hashToken(token);
    const issuedAt = nowS();
    const expiresAt = issuedAt + cls.ttlS;
    await this.writeIndexed(
      tokenHash,
      this.hashPayload(cls, id, issuedAt, expiresAt, binding),
      cls.indexKey(id),
      this.reusePayload(cls, token, tokenHash, issuedAt, expiresAt, binding),
      cls.ttlS,
      `${cls.kind} ${cls.idField}=${id}`,
      jobId,
    );
    return token;
  }

  private async readBinding(cls: TokenClass, id: string, jobId: string): Promise<BootBinding> {
    const payload = await this.readReusePayload(cls, id, jobId);
    return payload === null ? NO_BOOT_BINDING : bindingOf(payload);
  }

  private async writeIndexed(
    tokenHash: string,
    hashPayload: string,
    indexKey: string,
    indexPayload: string,
    ttlS: number,
    label: string,
    jobId: string,
  ): Promise<void> {
    await this.cache.secretSet(hashKey(tokenHash), hashPayload, ttlS, jobId);
    try {
      await this.cache.secretSet(indexKey, indexPayload, ttlS, jobId);
    } catch (error) {
      try {
        await this.cache.delete(hashKey(tokenHash), jobId);
      } catch (cleanupError) {
        void this.logger.warning(
          `agent-token mint compensation failed ${label} ` +
            `hash=${tokenHash.slice(0, 12)}... (orphan will expire at ${ttlS}s TTL): ${getErrorMessage(cleanupError)}`,
          { jobId },
        );
      }
      throw error;
    }
    void this.logger.info(`agent-token minted ${label} hash=${tokenHash.slice(0, 12)}... ttl=${ttlS}s`, { jobId });
  }

  private async revokeIndexed(indexKey: string, jobId: string): Promise<boolean> {
    const raw = await this.cache.secretGet(indexKey, jobId);
    if (raw === null) return false;
    const indexed = parseTokenPayload(raw, indexedHashSchema);
    if (indexed !== null) await this.cache.delete(hashKey(indexed.hash), jobId);
    await this.cache.delete(indexKey, jobId);
    return true;
  }

  // Index writes stay under the subject lock so a slide cannot resurrect keys a revoke/rotate deleted.
  private async mintOrReuse(cls: TokenClass, id: string, jobId: string): Promise<string> {
    return this.withLock(
      cls.lockKey(id),
      `${cls.idField}=${id}`,
      jobId,
      () => this.peekReuse(cls, id, jobId),
      async () => (await this.tryReuse(cls, id, jobId)) ?? (await this.mint(cls, id, jobId)),
    );
  }

  private async withLock<T>(
    lockKey: string,
    label: string,
    jobId: string,
    poll: () => Promise<T | null>,
    critical: () => Promise<T>,
  ): Promise<T> {
    const lockTimeout = this.mintLockTimeoutS;
    let lockToken = await this.cache.acquireLock(lockKey, Math.trunc(lockTimeout), jobId);

    if (lockToken === null) {
      for (let i = 0; i < this.mintPollIterations; i += 1) {
        await sleep(this.mintPollIntervalS * 1000);
        const polled = await poll();
        if (polled !== null) return polled;
        // Retry in-loop so a lock the holder already released is picked up without waiting out the full lock TTL.
        lockToken = await this.cache.acquireLock(lockKey, Math.trunc(lockTimeout), jobId);
        if (lockToken !== null) break;
      }

      if (lockToken === null) {
        void this.logger.warning(
          `agent-token mint lock contended on ${label} lock_key=${lockKey}; waiting ${lockTimeout}s for lock TTL and retrying`,
          { jobId },
        );
        await sleep(lockTimeout * 1000);

        const postWait = await poll();
        if (postWait !== null) return postWait;

        lockToken = await this.cache.acquireLock(lockKey, Math.trunc(lockTimeout), jobId);
        if (lockToken === null) {
          throw new AgentTokenMintContentionError(
            `agent-token mint: lock on ${label} still contended after ${lockTimeout}s wait; refusing to mint without lock`,
          );
        }
      }
    }

    try {
      return await critical();
    } finally {
      await this.cache.releaseLock(lockKey, lockToken, jobId);
    }
  }

  // The hash record is authoritative: a rotate/revoke deletes it before the index, so an index alone is never reusable.
  // An enforced lifetime limit is a non-answer here too; tryReuse logs and deletes once the lock is held.
  private async peekReuse(cls: TokenClass, id: string, jobId: string): Promise<string | null> {
    const record = await this.readLiveRecord(cls, id, jobId);
    if (record === null) return null;
    if (
      this.lifetimeExceeded(cls, record.stored.issued_at) &&
      decideRefusal(this.sessionIntegrityMode, 'token_lifetime', '').refuse
    ) {
      return null;
    }
    return record.indexed.token;
  }

  private async readLiveRecord(
    cls: TokenClass,
    id: string,
    jobId: string,
  ): Promise<{ indexed: ReusePayload; stored: TokenHashPayload } | null> {
    const indexed = await this.readReusePayload(cls, id, jobId);
    if (indexed === null) return null;
    const storedRaw = await this.cache.secretGet(hashKey(indexed.hash), jobId);
    const stored = storedRaw === null ? null : parseTokenPayload(storedRaw, hashPayloadSchema);
    return stored === null ? null : { indexed, stored };
  }

  private async readReusePayload(cls: TokenClass, id: string, jobId: string): Promise<ReusePayload | null> {
    const raw = await this.cache.secretGet(cls.indexKey(id), jobId);
    return raw === null ? null : parseTokenPayload(raw, reusePayloadSchema);
  }

  private async tryReuse(cls: TokenClass, id: string, jobId: string): Promise<string | null> {
    const record = await this.readLiveRecord(cls, id, jobId);
    if (record === null) return null;
    const { indexed: payload, stored } = record;
    const now = nowS();
    if (this.lifetimeExceeded(cls, stored.issued_at)) {
      const decision = decideRefusal(
        this.sessionIntegrityMode,
        'token_lifetime',
        `${cls.idField}=${id} age_s=${now - stored.issued_at}`,
      );
      if (decision.line !== null) void this.logger.warning(decision.line, { jobId });
      if (decision.refuse) {
        await this.revokeIndexed(cls.indexKey(id), jobId);
        return null;
      }
    }
    const expiresAt = now + cls.ttlS;
    const issuedAt = payload.issued_at ?? stored.issued_at;
    // the slide rewrites both records from scratch, so the binding of the index record goes back into each
    const binding = bindingOf(payload);
    await this.cache.secretSet(
      cls.indexKey(id),
      this.reusePayload(cls, payload.token, payload.hash, issuedAt, expiresAt, binding),
      cls.ttlS,
      jobId,
    );
    await this.cache.secretSet(
      hashKey(payload.hash),
      this.hashPayload(cls, id, issuedAt, expiresAt, binding),
      cls.ttlS,
      jobId,
    );
    return payload.token;
  }
}
