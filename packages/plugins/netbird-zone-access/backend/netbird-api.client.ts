import { getPluginConfigToken } from '@hydrahost/plugin-sdk';
import { HttpException, HttpStatus, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { joinUrl, OutboundRequestError, requestJson, TRANSIENT_TRANSPORT_CODES } from '@repo/utils/outbound-http';
import { z, ZodError } from 'zod';

import {
  type NetbirdGroup,
  NetbirdGroupListSchema,
  NetbirdGroupSchema,
  type NetbirdNetwork,
  NetbirdNetworkListSchema,
  type NetbirdNetworkResource,
  NetbirdNetworkResourceListSchema,
  NetbirdNetworkResourceSchema,
  NetbirdNetworkSchema,
  type NetbirdPeer,
  NetbirdPeerListSchema,
  type NetbirdPolicy,
  type NetbirdPolicyDetail,
  NetbirdPolicyDetailSchema,
  NetbirdPolicyListSchema,
  NetbirdPolicySchema,
  type NetbirdRouter,
  NetbirdRouterListSchema,
  NetbirdRouterSchema,
  NetbirdSetupKeySchema,
  type NetbirdZoneAccessConfig,
} from '../schemas';
import { isPlanMode, NetbirdPlanModeException } from './netbird-mode';

const NETBIRD_CONFIG_TOKEN = getPluginConfigToken('netbird-zone-access');

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 5;
const RETRY_BACKOFF_MS = 500;
const RATE_LIMIT_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 10_000;
const MAX_RETRY_AFTER_MS = 60_000;
const NON_IDEMPOTENT_METHODS = new Set(['POST', 'PATCH', 'PUT']);

type NetbirdMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface NetbirdRequest<T extends z.ZodType> {
  method?: NetbirdMethod;
  url?: string;
  data?: object;
  schema: T;
}

function backoff(baseMs: number, attempt: number): number {
  return Math.min(baseMs * 2 ** (attempt - 1), MAX_BACKOFF_MS);
}

function retryAfterMs(header: unknown): number | undefined {
  if (typeof header !== 'string' || header.trim() === '') return undefined;
  // fetch joins a repeated header with ", ", and the first Retry-After is the one that counts.
  const [first = ''] = header.split(', ', 1);
  const seconds = first.trim() === '' ? Number.NaN : Number(first);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.max(ms, 0) : undefined;
}

export interface NetbirdNetworkResourceSpec {
  name: string;
  description?: string;
  address: string;
  enabled: boolean;
  groups: string[];
}

/** A NetBird error with a message body, kept as a 500 with the upstream status beside it. */
export class UpstreamHttpException extends HttpException {
  constructor(
    message: string,
    readonly upstreamStatus: number,
  ) {
    super(message, HttpStatus.INTERNAL_SERVER_ERROR);
  }
}

function upstreamMessage(data: unknown): string | undefined {
  if (data === null || typeof data !== 'object' || !('message' in data)) return undefined;
  return typeof data.message === 'string' && data.message.length > 0 ? data.message : undefined;
}

export interface NetbirdPolicySpec {
  name: string;
  description?: string;
  enabled: boolean;
  rules: Array<{
    name: string;
    enabled: boolean;
    action: 'accept' | 'drop';
    bidirectional: boolean;
    protocol: 'all' | 'tcp' | 'udp' | 'icmp';
    sources: string[];
    destinations: string[];
  }>;
}

const routerBody = (peerGroupId: string, masquerade: boolean) => ({
  peer_groups: [peerGroupId],
  metric: 9999,
  masquerade,
  enabled: true,
});

@Injectable()
export class NetbirdApiClient {
  private readonly baseHeaders: Record<string, string>;

  constructor(
    @Inject(NETBIRD_CONFIG_TOKEN)
    private readonly config: NetbirdZoneAccessConfig,
  ) {
    this.baseHeaders = {
      Authorization: `Token ${this.config.apiToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  async request<T extends z.ZodType>({ method, url, data, schema }: NetbirdRequest<T>): Promise<z.infer<T>> {
    const verb = method ?? 'GET';
    if (verb !== 'GET' && isPlanMode(this.config)) {
      throw new NetbirdPlanModeException(`NetBird ${verb} ${url ?? ''}`);
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        return schema.parse(await this.send(method, url, data));
      } catch (error) {
        lastError = error;
        const delay = attempt < MAX_ATTEMPTS ? this.retryDelay(error, verb, attempt) : undefined;
        if (delay === undefined) break;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    return this.throwHttpException(lastError);
  }

  private async send(method: NetbirdMethod | undefined, url: string | undefined, data: object | undefined) {
    const response = await requestJson(joinUrl(this.config.apiBaseUrl, url), {
      method,
      headers: this.baseHeaders,
      body: data === undefined ? undefined : JSON.stringify(data),
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    return response.data;
  }

  private retryDelay(error: unknown, verb: NetbirdMethod, attempt: number): number | undefined {
    if (error instanceof OutboundRequestError && error.response?.status === 429) {
      const retryAfter = retryAfterMs(error.response.headers?.get('retry-after'));
      if (retryAfter === undefined) return backoff(RATE_LIMIT_BACKOFF_MS, attempt);
      return retryAfter <= MAX_RETRY_AFTER_MS ? retryAfter : undefined;
    }
    return this.isRetryable(error, verb) ? backoff(RETRY_BACKOFF_MS, attempt) : undefined;
  }

  private isRetryable(error: unknown, verb: NetbirdMethod): boolean {
    if (!(error instanceof OutboundRequestError)) return false;
    if (NON_IDEMPOTENT_METHODS.has(verb)) return false;
    if (error.code !== undefined && TRANSIENT_TRANSPORT_CODES.has(error.code)) return true;
    const status = error.response?.status;
    return status !== undefined && status >= 500 && status <= 599;
  }

  private throwHttpException(error: unknown): never {
    if (error instanceof ZodError) {
      throw new HttpException(
        `NetBird response failed Zod validation: ${error.issues.map((i) => `[${i.path.join('.')}] ${i.message}`).join('; ')}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    if (error instanceof OutboundRequestError) {
      const status = error.response?.status;
      const data = error.response?.data;
      // NetBird returns 404 for a missing resource, but 400 with a "not found" body for a missing group.
      if (status === 404 || this.bodyIndicatesNotFound(data)) {
        throw new NotFoundException('NetBird resource not found');
      }
      const message = upstreamMessage(data);
      if (status !== undefined && message !== undefined) {
        throw new UpstreamHttpException(`NetBird request failed (${status}): ${message}`, status);
      }
      throw new HttpException(
        `NetBird request failed: ${status ?? 'no-response'} ${error.message}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    throw new HttpException('NetBird request failed: unknown error', HttpStatus.INTERNAL_SERVER_ERROR);
  }

  private bodyIndicatesNotFound(data: unknown): boolean {
    if (data === null || typeof data !== 'object') return false;
    if ('code' in data && data.code === 404) return true;
    const message = 'message' in data && typeof data.message === 'string' ? data.message : '';
    return /not found|does not exist|no such/i.test(message);
  }

  listGroups(): Promise<NetbirdGroup[]> {
    return this.request({ method: 'GET', url: '/api/groups', schema: NetbirdGroupListSchema });
  }

  listPeers(): Promise<NetbirdPeer[]> {
    return this.request({ method: 'GET', url: '/api/peers', schema: NetbirdPeerListSchema });
  }

  getGroup(id: string): Promise<NetbirdGroup> {
    return this.request({ method: 'GET', url: `/api/groups/${id}`, schema: NetbirdGroupSchema });
  }

  createGroup(name: string): Promise<NetbirdGroup> {
    return this.request({ method: 'POST', url: '/api/groups', data: { name }, schema: NetbirdGroupSchema });
  }

  updateGroup(group: Pick<NetbirdGroup, 'id' | 'resources'>, name: string, peers: string[]): Promise<NetbirdGroup> {
    return this.request({
      method: 'PUT',
      url: `/api/groups/${group.id}`,
      data: { name, peers, resources: group.resources ?? [] },
      schema: NetbirdGroupSchema,
    });
  }

  async deleteGroup(id: string): Promise<void> {
    await this.request({ method: 'DELETE', url: `/api/groups/${id}`, schema: z.unknown() });
  }

  createNetwork(name: string): Promise<NetbirdNetwork> {
    return this.request({ method: 'POST', url: '/api/networks', data: { name }, schema: NetbirdNetworkSchema });
  }

  listNetworks(): Promise<NetbirdNetwork[]> {
    return this.request({ method: 'GET', url: '/api/networks', schema: NetbirdNetworkListSchema });
  }

  updateNetwork(id: string, name: string): Promise<NetbirdNetwork> {
    return this.request({ method: 'PUT', url: `/api/networks/${id}`, data: { name }, schema: NetbirdNetworkSchema });
  }

  async deleteNetwork(id: string): Promise<void> {
    await this.request({ method: 'DELETE', url: `/api/networks/${id}`, schema: z.unknown() });
  }

  createRouter(networkId: string, peerGroupId: string) {
    return this.request({
      method: 'POST',
      url: `/api/networks/${networkId}/routers`,
      data: routerBody(peerGroupId, this.config.routerMasquerade),
      schema: NetbirdRouterSchema,
    });
  }

  updateRouter(networkId: string, id: string, peerGroupId: string) {
    return this.request({
      method: 'PUT',
      url: `/api/networks/${networkId}/routers/${id}`,
      data: routerBody(peerGroupId, this.config.routerMasquerade),
      schema: NetbirdRouterSchema,
    });
  }

  async listRouters(networkId: string): Promise<NetbirdRouter[]> {
    const routers = await this.request({
      method: 'GET',
      url: `/api/networks/${networkId}/routers`,
      schema: NetbirdRouterListSchema,
    });
    return routers ?? [];
  }

  async deleteRouter(networkId: string, id: string): Promise<void> {
    await this.request({ method: 'DELETE', url: `/api/networks/${networkId}/routers/${id}`, schema: z.unknown() });
  }

  createNetworkResource(networkId: string, name: string, address: string, groups: string[]) {
    return this.request({
      method: 'POST',
      url: `/api/networks/${networkId}/resources`,
      data: { name, address, enabled: true, groups },
      schema: NetbirdNetworkResourceSchema,
    });
  }

  async listNetworkResources(networkId: string): Promise<NetbirdNetworkResource[]> {
    const resources = await this.request({
      method: 'GET',
      url: `/api/networks/${networkId}/resources`,
      schema: NetbirdNetworkResourceListSchema,
    });
    return resources ?? [];
  }

  updateNetworkResource(networkId: string, id: string, spec: NetbirdNetworkResourceSpec) {
    return this.request({
      method: 'PUT',
      url: `/api/networks/${networkId}/resources/${id}`,
      data: spec,
      schema: NetbirdNetworkResourceSchema,
    });
  }

  async deleteNetworkResource(networkId: string, id: string): Promise<void> {
    await this.request({ method: 'DELETE', url: `/api/networks/${networkId}/resources/${id}`, schema: z.unknown() });
  }

  createPolicy(spec: NetbirdPolicySpec): Promise<NetbirdPolicy> {
    return this.request({ method: 'POST', url: '/api/policies', data: spec, schema: NetbirdPolicySchema });
  }

  listPolicies(): Promise<NetbirdPolicyDetail[]> {
    return this.request({ method: 'GET', url: '/api/policies', schema: NetbirdPolicyListSchema });
  }

  getPolicy(id: string): Promise<NetbirdPolicyDetail> {
    return this.request({ method: 'GET', url: `/api/policies/${id}`, schema: NetbirdPolicyDetailSchema });
  }

  updatePolicy(id: string, spec: NetbirdPolicySpec): Promise<NetbirdPolicy> {
    return this.request({ method: 'PUT', url: `/api/policies/${id}`, data: spec, schema: NetbirdPolicySchema });
  }

  async deletePolicy(id: string): Promise<void> {
    await this.request({ method: 'DELETE', url: `/api/policies/${id}`, schema: z.unknown() });
  }

  createSetupKey(input: {
    name: string;
    expiresSeconds: number;
    autoGroups: string[];
    usageLimit?: number;
    ephemeral?: boolean;
    allowExtraDnsLabels?: boolean;
  }) {
    const usageLimit = input.usageLimit ?? 1;
    return this.request({
      method: 'POST',
      url: '/api/setup-keys',
      data: {
        name: input.name,
        type: usageLimit === 1 ? 'one-off' : 'reusable',
        expires_in: input.expiresSeconds,
        auto_groups: input.autoGroups,
        usage_limit: usageLimit,
        ...(input.ephemeral !== undefined && { ephemeral: input.ephemeral }),
        ...(input.allowExtraDnsLabels !== undefined && { allow_extra_dns_labels: input.allowExtraDnsLabels }),
      },
      schema: NetbirdSetupKeySchema,
    });
  }

  async deleteSetupKey(id: string): Promise<void> {
    await this.request({ method: 'DELETE', url: `/api/setup-keys/${id}`, schema: z.unknown() });
  }
}
