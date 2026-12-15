import { randomBytes } from 'node:crypto';
import { getErrorMessage } from '../common/error-utils';

import { Injectable } from '@nestjs/common';

import type {
  AgentTokenServicePort,
  AuthSubject,
  BootstrapExchangePort,
  BootstrapSubject,
  DeviceCredentialMsg,
} from '@repo/agent-channel-server';
import { sleep } from '@repo/utils';

import { RedisConnectionError, RedisOperationError } from '../common/redis/redis-client';

import { ContextLogger } from '../logger/logger.service';

import { type AgentAuthConfig, getAgentAuthConfig } from './agent-auth.config';
import {
  bootstrapKey,
  deviceKey,
  discoveryKey,
  hashKey,
  hashPayloadSchema,
  hashToken,
  indexedHashSchema,
  parseTokenPayload,
  type RenewableKind,
  type ReusePayload,
  reusePayloadSchema,
  serializeTokenPayload,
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
}

// Subject shapes moved to the shared agent-channel package (the auth interceptor consumes them); re-exported for app consumers.
export type { AuthSubject, BootstrapSubject, DeviceSubject, DiscoverySubject } from '@repo/agent-channel-server';

export class AgentTokenMintContentionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentTokenMintContentionError';
  }
}

export interface AgentTokenServiceOptions {
  tokenBytes?: number;
  discoveryTtlS?: number;
  deviceTtlS?: number;
  bootstrapTtlS?: number;
  mintLockTimeoutS?: number;
  mintPollIntervalS?: number;
  mintPollIterations?: number;
}

function nowS(): number {
  return Math.floor(Date.now() / 1000);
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
    rotate: (kind, subjectId) => this.rotate(kind, subjectId),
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

  async rotate(kind: RenewableKind, subjectId: string, jobId = ''): Promise<DeviceCredentialMsg> {
    const cls = this.classes[kind];
    const token = await this.withLock(
      cls.lockKey(subjectId),
      `${cls.idField}=${subjectId}`,
      jobId,
      NO_POLL,
      async () => {
        await this.revokeIndexed(cls.indexKey(subjectId), jobId);
        return this.mint(cls, subjectId, jobId);
      },
    );
    return { token, expiresInS: cls.ttlS };
  }

  async revoke(kind: RenewableKind, subjectId: string, jobId = ''): Promise<void> {
    const cls = this.classes[kind];
    await this.withLock(cls.lockKey(subjectId), `${cls.idField}=${subjectId}`, jobId, NO_POLL, () =>
      this.revokeIndexed(cls.indexKey(subjectId), jobId),
    );
  }

  async mintBootstrap(grants: RenewableKind, subjectId: string, jobId = ''): Promise<string> {
    const indexKey = bootstrapKey(grants, subjectId);
    const label = `bootstrap_${this.classes[grants].idField}=${subjectId}`;
    return this.withLock(`agent-token:mint:bootstrap:${grants}:${subjectId}`, label, jobId, NO_POLL, async () => {
      await this.revokeIndexed(indexKey, jobId);
      const token = randomBytes(this.tokenBytes).toString('hex');
      const tokenHash = hashToken(token);
      const issuedAt = nowS();
      const expiresAt = issuedAt + this.bootstrapTtlS;
      const hashPayload = serializeTokenPayload({
        kind: 'bootstrap',
        grants,
        subject_id: subjectId,
        issued_at: issuedAt,
        expires_at: expiresAt,
      });
      const indexPayload = serializeTokenPayload({ hash: tokenHash, issued_at: issuedAt, expires_at: expiresAt });
      await this.writeIndexed(tokenHash, hashPayload, indexKey, indexPayload, this.bootstrapTtlS, label, jobId);
      return token;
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
      return raw === null ? null : this.toBootstrap(raw, tokenHash);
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
        return { kind: 'device', deviceId: payload.device_id, issuedAt: payload.issued_at };
      case 'discovery':
        if (payload.expires_at <= nowS()) return null;
        return {
          kind: 'discovery',
          discoveryId: payload.discovery_id,
          issuedAt: payload.issued_at,
          expiresAt: payload.expires_at,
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
        };
    }
  }

  private hashPayload(cls: TokenClass, id: string, issuedAt: number, expiresAt: number): string {
    const base = { kind: cls.kind, [cls.idField]: id, issued_at: issuedAt };
    return serializeTokenPayload(cls.carriesExpiry ? { ...base, expires_at: expiresAt } : base);
  }

  private reusePayload(cls: TokenClass, token: string, tokenHash: string, issuedAt: number, expiresAt: number): string {
    const base = { token, hash: tokenHash, issued_at: issuedAt };
    return serializeTokenPayload(cls.carriesExpiry ? { ...base, expires_at: expiresAt } : base);
  }

  private async mint(cls: TokenClass, id: string, jobId: string): Promise<string> {
    const token = randomBytes(this.tokenBytes).toString('hex');
    const tokenHash = hashToken(token);
    const issuedAt = nowS();
    const expiresAt = issuedAt + cls.ttlS;
    await this.writeIndexed(
      tokenHash,
      this.hashPayload(cls, id, issuedAt, expiresAt),
      cls.indexKey(id),
      this.reusePayload(cls, token, tokenHash, issuedAt, expiresAt),
      cls.ttlS,
      `${cls.kind} ${cls.idField}=${id}`,
      jobId,
    );
    return token;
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

  private async revokeIndexed(indexKey: string, jobId: string): Promise<void> {
    const raw = await this.cache.secretGet(indexKey, jobId);
    if (raw === null) return;
    const indexed = parseTokenPayload(raw, indexedHashSchema);
    if (indexed !== null) await this.cache.delete(hashKey(indexed.hash), jobId);
    await this.cache.delete(indexKey, jobId);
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
  private async peekReuse(cls: TokenClass, id: string, jobId: string): Promise<string | null> {
    const payload = await this.readReusePayload(cls, id, jobId);
    if (payload === null) return null;
    return (await this.cache.secretGet(hashKey(payload.hash), jobId)) === null ? null : payload.token;
  }

  private async readReusePayload(cls: TokenClass, id: string, jobId: string): Promise<ReusePayload | null> {
    const raw = await this.cache.secretGet(cls.indexKey(id), jobId);
    return raw === null ? null : parseTokenPayload(raw, reusePayloadSchema);
  }

  private async tryReuse(cls: TokenClass, id: string, jobId: string): Promise<string | null> {
    const payload = await this.readReusePayload(cls, id, jobId);
    if (payload === null) return null;
    if ((await this.cache.secretGet(hashKey(payload.hash), jobId)) === null) return null;
    const now = nowS();
    const expiresAt = now + cls.ttlS;
    const issuedAt = payload.issued_at ?? now;
    await this.cache.secretSet(
      cls.indexKey(id),
      this.reusePayload(cls, payload.token, payload.hash, issuedAt, expiresAt),
      cls.ttlS,
      jobId,
    );
    await this.cache.secretSet(hashKey(payload.hash), this.hashPayload(cls, id, issuedAt, expiresAt), cls.ttlS, jobId);
    return payload.token;
  }
}
