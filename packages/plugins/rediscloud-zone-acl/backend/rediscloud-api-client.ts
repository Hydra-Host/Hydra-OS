import { getPluginConfigToken } from '@hydrahost/plugin-sdk';
import { BadGatewayException, Inject, Injectable, Logger } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';

import type { z } from 'zod';
import type { RedisCloudZoneAclConfig } from '../schemas';
import type { AclRole, AclRule, AclUser, TaskEnvelope } from './rediscloud-api.schemas';
import {
  AclRoleListSchema,
  AclRuleListSchema,
  AclUserListSchema,
  DatabaseListSchema,
  DatabaseStatusSchema,
  SubscriptionListSchema,
  TaskEnvelopeSchema,
  TaskStatus,
} from './rediscloud-api.schemas';
import { isPlanMode, RedisCloudPlanModeException } from './rediscloud-mode';

const REDISCLOUD_ZONE_ACL_CONFIG_TOKEN = getPluginConfigToken('rediscloud-zone-acl');

const REQUEST_TIMEOUT_MS = 15_000;
const TASK_POLL_INTERVAL_MS = 2_000;
const TASK_POLL_MAX_ATTEMPTS = 60;
const DATABASE_POLL_INTERVAL_MS = 30_000;
const DATABASE_POLL_MAX_ATTEMPTS = 360;

export type RedisCloudPlanType = 'pro' | 'fixed';

export interface ResolvedSubscription {
  id: number;
  planType: RedisCloudPlanType;
}

export interface DatabaseRef {
  subscriptionId: number;
  databaseId: number;
  planType: RedisCloudPlanType;
}

export interface ResolvedDatabase {
  databaseId: number;
  publicEndpoint?: string;
  tls: boolean;
}

export class RedisCloudDatabaseNotActiveError extends BadGatewayException {
  constructor(databaseId: number, minutes: number) {
    super({ message: `RedisCloud database ${databaseId} did not return to active within ${minutes} minutes` });
  }
}

// Pro first so an account holding both plan types keeps resolving a same-named Pro subscription
const PLAN_SEARCH_ORDER: RedisCloudPlanType[] = ['pro', 'fixed'];

const PLAN_BASE_PATHS: Record<RedisCloudPlanType, string> = {
  pro: '/subscriptions',
  fixed: '/fixed/subscriptions',
};

// ProcessorResponse.error not-found codes (e.g. "ACL_USER_NOT_FOUND") all end in "_NOT_FOUND".
function isNotFoundTaskError(task: TaskEnvelope): boolean {
  const error = task.response?.error;
  if (typeof error === 'string' && error.endsWith('_NOT_FOUND')) return true;
  const additionalInfo = task.response?.additionalInfo ?? '';
  return /not found|does not exist|no such/i.test(additionalInfo);
}

@Injectable()
export class RedisCloudApiClient {
  private readonly logger = new Logger(RedisCloudApiClient.name);

  constructor(@Inject(REDISCLOUD_ZONE_ACL_CONFIG_TOKEN) private readonly config: RedisCloudZoneAclConfig) {}

  async resolveSubscription(name: string): Promise<ResolvedSubscription> {
    for (const planType of PLAN_SEARCH_ORDER) {
      const path = PLAN_BASE_PATHS[planType];
      const response = await this.request('GET', path);
      if (response === null) continue;
      const match = this.parse(SubscriptionListSchema, response, path).subscriptions.find(
        (subscription) => subscription.name === name,
      );
      if (match) return { id: match.id, planType };
    }
    this.logger.warn(`RedisCloud subscription "${name}" not found in Pro or Essentials subscriptions`);
    throw new BadGatewayException({ message: 'RedisCloud subscription not found' });
  }

  async resolveDatabase(subscription: ResolvedSubscription, name: string): Promise<ResolvedDatabase> {
    const path = `${PLAN_BASE_PATHS[subscription.planType]}/${subscription.id}/databases`;
    const parsed = this.parse(DatabaseListSchema, await this.request('GET', path), path);
    const entries = Array.isArray(parsed.subscription) ? parsed.subscription : [parsed.subscription];
    const match = entries.flatMap((entry) => entry.databases).find((database) => database.name === name);
    if (!match) {
      this.logger.warn(
        `RedisCloud database "${name}" not found in ${subscription.planType} subscription ${subscription.id}`,
      );
      throw new BadGatewayException({ message: 'RedisCloud database not found' });
    }
    return {
      databaseId: match.databaseId,
      publicEndpoint: match.publicEndpoint,
      tls: match.security?.enableTls === true,
    };
  }

  async getDatabaseStatus(database: DatabaseRef): Promise<string> {
    const path = `${PLAN_BASE_PATHS[database.planType]}/${database.subscriptionId}/databases/${database.databaseId}`;
    return this.parse(DatabaseStatusSchema, await this.request('GET', path), path).status;
  }

  private async waitForDatabaseActive(database: DatabaseRef, signal?: AbortSignal): Promise<void> {
    for (let attempt = 0; attempt < DATABASE_POLL_MAX_ATTEMPTS; attempt += 1) {
      signal?.throwIfAborted();
      if ((await this.getDatabaseStatus(database)) === 'active') return;
      await this.sleep(DATABASE_POLL_INTERVAL_MS, signal);
    }
    this.logger.warn(`RedisCloud database ${database.databaseId} did not return to active in time`);
    throw new RedisCloudDatabaseNotActiveError(
      database.databaseId,
      (DATABASE_POLL_MAX_ATTEMPTS * DATABASE_POLL_INTERVAL_MS) / 60_000,
    );
  }

  async listAclUsers(): Promise<AclUser[]> {
    return this.parse(AclUserListSchema, await this.request('GET', '/acl/users'), '/acl/users').users;
  }

  async listAclRoles(): Promise<AclRole[]> {
    return this.parse(AclRoleListSchema, await this.request('GET', '/acl/roles'), '/acl/roles').roles;
  }

  async listAclRules(): Promise<AclRule[]> {
    return this.parse(AclRuleListSchema, await this.request('GET', '/acl/redisRules'), '/acl/redisRules').redisRules;
  }

  async createAclRule(name: string, redisRule: string): Promise<number> {
    return this.createResource('POST', '/acl/redisRules', { name, redisRule });
  }

  async updateAclRule(
    ruleId: number,
    name: string,
    redisRule: string,
    database: DatabaseRef,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.waitForDatabaseActive(database, signal);
    const path = `/acl/redisRules/${ruleId}`;
    await this.awaitTask(
      this.parse(TaskEnvelopeSchema, await this.request('PUT', path, { name, redisRule }), path),
      path,
    );
  }

  async createAclRole(name: string, ruleName: string, database: DatabaseRef, signal?: AbortSignal): Promise<number> {
    await this.waitForDatabaseActive(database, signal);
    return this.createResource('POST', '/acl/roles', {
      name,
      redisRules: [
        {
          ruleName,
          databases: [{ subscriptionId: database.subscriptionId, databaseId: database.databaseId }],
        },
      ],
    });
  }

  async createAclUser(
    name: string,
    role: string,
    password: string,
    database: DatabaseRef,
    signal?: AbortSignal,
  ): Promise<number> {
    await this.waitForDatabaseActive(database, signal);
    return this.createResource('POST', '/acl/users', { name, role, password });
  }

  async updateAclUser(
    userId: number,
    role: string,
    password: string,
    database: DatabaseRef,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.waitForDatabaseActive(database, signal);
    const path = `/acl/users/${userId}`;
    await this.awaitTask(
      this.parse(TaskEnvelopeSchema, await this.request('PUT', path, { role, password }), path),
      path,
    );
  }

  async deleteAclUser(userId: number, database: DatabaseRef, signal?: AbortSignal): Promise<void> {
    await this.waitForDatabaseActive(database, signal);
    await this.deleteResource(`/acl/users/${userId}`);
  }

  async deleteAclRole(roleId: number, database: DatabaseRef, signal?: AbortSignal): Promise<void> {
    await this.waitForDatabaseActive(database, signal);
    await this.deleteResource(`/acl/roles/${roleId}`);
  }

  async deleteAclRule(ruleId: number): Promise<void> {
    await this.deleteResource(`/acl/redisRules/${ruleId}`);
  }

  private async createResource(method: string, path: string, body: unknown): Promise<number> {
    const submitted = this.parse(TaskEnvelopeSchema, await this.request(method, path, body), path);
    const completed = await this.awaitTask(submitted, path);
    const resourceId = completed.response?.resourceId ?? completed.response?.resource?.id;
    if (resourceId === undefined) {
      this.logger.warn(`RedisCloud task ${completed.taskId} for ${path} completed without a resource id`);
      throw new BadGatewayException({ message: 'RedisCloud task completed without a resource id' });
    }
    return resourceId;
  }

  private async deleteResource(path: string): Promise<void> {
    const result = await this.request('DELETE', path, undefined, { tolerateNotFound: true });
    if (result === null) {
      return;
    }
    await this.awaitTask(this.parse(TaskEnvelopeSchema, result, path), path, { tolerateNotFound: true });
  }

  private async awaitTask(
    task: TaskEnvelope,
    path: string,
    opts?: { tolerateNotFound?: boolean },
  ): Promise<TaskEnvelope> {
    let current = task;
    for (let attempt = 0; ; attempt += 1) {
      if (current.status === TaskStatus.ProcessingCompleted) {
        return current;
      }
      if (current.status === TaskStatus.ProcessingError) {
        const detail = current.response?.additionalInfo ?? current.response?.error ?? current.description ?? 'unknown';
        if (opts?.tolerateNotFound && isNotFoundTaskError(current)) {
          this.logger.log(`RedisCloud ${path} already absent (${detail}); treating deletion as success`);
          return current;
        }
        this.logger.warn(`RedisCloud task ${current.taskId} for ${path} failed: ${detail}`);
        throw new BadGatewayException({ message: 'RedisCloud task failed' });
      }
      if (attempt >= TASK_POLL_MAX_ATTEMPTS) {
        break;
      }
      await this.sleep(TASK_POLL_INTERVAL_MS);
      const taskPath = `/tasks/${current.taskId}`;
      current = this.parse(TaskEnvelopeSchema, await this.request('GET', taskPath), taskPath);
    }
    this.logger.warn(`RedisCloud task ${current.taskId} for ${path} did not complete in time`);
    throw new BadGatewayException({ message: 'RedisCloud task timed out' });
  }

  private parse<S extends z.ZodTypeAny>(schema: S, payload: unknown, path: string): z.infer<S> {
    const result = schema.safeParse(payload);
    if (!result.success) {
      this.logger.warn(`RedisCloud ${path} returned an unexpected response: ${result.error.message.slice(0, 500)}`);
      throw new BadGatewayException({ message: 'RedisCloud returned an unexpected response' });
    }
    return result.data;
  }

  protected sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return delay(ms, undefined, { signal });
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    opts?: { tolerateNotFound?: boolean },
  ): Promise<unknown> {
    if (method !== 'GET' && isPlanMode(this.config)) {
      throw new RedisCloudPlanModeException(`RedisCloud ${method} ${path}`);
    }
    const url = `${this.config.apiBaseUrl}${path}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-api-key': this.config.apiKey,
          'x-api-secret-key': this.config.apiSecret,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      this.logger.warn(
        `RedisCloud ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new BadGatewayException({ message: 'RedisCloud is unreachable' });
    }

    if (response.status === 404 && opts?.tolerateNotFound) {
      return null;
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      this.logger.warn(`RedisCloud ${method} ${path} failed (${response.status}): ${detail.slice(0, 500)}`);
      throw new BadGatewayException({ message: 'RedisCloud request failed' });
    }

    const raw = await response.text();
    if (raw.length === 0) {
      return null;
    }

    try {
      return JSON.parse(raw);
    } catch {
      throw new BadGatewayException({ message: 'RedisCloud returned a malformed response' });
    }
  }
}
