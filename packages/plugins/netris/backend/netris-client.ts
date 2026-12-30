import { getPluginConfigToken } from '@hydrahost/plugin-sdk';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';

import type { NetrisConfig } from '../schemas';
import {
  NetrisCreateAllocationRequest,
  NetrisCreateNatRuleRequest,
  NetrisCreateSubnetRequest,
  NetrisCreateVnetRequest,
  NetrisGetHardwareResponseSchema,
  NetrisPortQueryParams,
  NetrisSubnetListResponseSchema,
  NetrisSubnetQueryParams,
  NetrisTenantsListResponseSchema,
  NetrisUpdateServerRequest,
  NetrisUpdateSubnetRequest,
  NetrisUpdateVnetRequest,
  NetrisVpcListResponseSchema,
} from './netris.types';

const NETRIS_CONFIG = getPluginConfigToken('netris');

const DataIdResponseSchema = z.object({ data: z.object({ id: z.number() }).partial().nullish() }).passthrough();
const DataIdListOrObjectResponseSchema = z
  .object({
    data: z
      .union([z.object({ id: z.number() }).passthrough(), z.array(z.object({ id: z.number() }).passthrough())])
      .nullish(),
  })
  .passthrough()
  .transform((response) => ({
    ...response,
    data: Array.isArray(response.data) ? (response.data[0] ?? undefined) : response.data,
  }));
const IdResponseSchema = z.object({ id: z.number() }).partial().passthrough();
const IdNameListResponseSchema = z
  .object({ data: z.array(z.object({ id: z.number(), name: z.string() }).passthrough()) })
  .passthrough();
const DataArrayResponseSchema = z.object({ data: z.array(z.unknown()) }).passthrough();
const VnetByIdResponseSchema = z
  .object({
    data: z
      .object({
        id: z.number(),
        name: z.string(),
        sites: z.array(z.object({ id: z.number(), name: z.string() }).passthrough()).optional(),
      })
      .passthrough(),
  })
  .passthrough();
const UnknownResponseSchema = z.unknown();

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

@Injectable()
export class NetrisClient {
  private readonly baseUrl: string;
  private netrisCookie: string | null = null;

  constructor(@Inject(NETRIS_CONFIG) private readonly config: NetrisConfig) {
    this.baseUrl = config.apiUrl.endsWith('/') ? config.apiUrl.slice(0, -1) : config.apiUrl;
  }

  get enabled(): boolean {
    return Boolean(this.config.username && this.config.password);
  }

  async authenticate(): Promise<void> {
    const payload = { user: this.config.username, password: this.config.password };
    const response = await fetch(`${this.baseUrl}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      throw new Error(`Netris authentication failed: ${response.status} ${response.statusText}`);
    }
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) {
      const cookie = setCookie.split(',').find((c) => c.trim().startsWith('connect.sid='));
      if (cookie) this.netrisCookie = cookie.split(';')[0].trim();
    }
  }

  private buildUrl(path: string, params?: Record<string, unknown>): string {
    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) for (const v of value) url.searchParams.append(key, String(v));
        else url.searchParams.append(key, String(value));
      }
    }
    return url.toString();
  }

  private async request<T>(config: {
    method: HttpMethod;
    url: string;
    schema: z.ZodType<T, z.ZodTypeDef, unknown>;
    data?: unknown;
    params?: Record<string, unknown>;
    headers?: Record<string, string>;
  }): Promise<T> {
    const response = await fetch(this.buildUrl(config.url, config.params), {
      method: config.method,
      headers: {
        'Content-Type': 'application/json',
        ...(this.netrisCookie ? { Cookie: this.netrisCookie } : {}),
        ...(config.headers ?? {}),
      },
      body: config.data === undefined ? undefined : JSON.stringify(config.data),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const error = new Error(`Netris ${config.method} ${config.url} failed: ${response.status} ${body}`);
      Object.assign(error, { status: response.status });
      throw error;
    }
    const text = await response.text();
    const json: unknown = text ? JSON.parse(text) : undefined;
    return config.schema.parse(json);
  }

  private async authenticatedRequest<T>(config: {
    method: HttpMethod;
    url: string;
    schema: z.ZodType<T, z.ZodTypeDef, unknown>;
    data?: unknown;
    params?: Record<string, unknown>;
    headers?: Record<string, string>;
  }): Promise<T> {
    if (!this.netrisCookie) {
      await this.authenticate();
    }
    try {
      return await this.request(config);
    } catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 401) {
        this.netrisCookie = null;
        await this.authenticate();
        return this.request(config);
      }
      throw error;
    }
  }

  getTenants() {
    return this.authenticatedRequest({ method: 'GET', url: '/api/tenants', schema: NetrisTenantsListResponseSchema });
  }
  createTenant(tenant: { name: string; description?: string }) {
    return this.authenticatedRequest({
      method: 'POST',
      url: '/api/tenants',
      schema: DataIdResponseSchema,
      data: tenant,
    });
  }
  deleteTenant(tenantId: number) {
    return this.authenticatedRequest({
      method: 'DELETE',
      url: `/api/tenants/${tenantId}`,
      schema: UnknownResponseSchema,
    });
  }

  getSites() {
    return this.authenticatedRequest({ method: 'GET', url: '/api/v2/sites', schema: IdNameListResponseSchema });
  }

  getVpcs() {
    return this.authenticatedRequest({ method: 'GET', url: '/api/v2/vpc', schema: NetrisVpcListResponseSchema });
  }
  createVpc(vpcData: {
    name: string;
    adminTenant: { id: number; name: string };
    guestTenant: { id: number; name: string }[];
    tags?: string[];
  }) {
    return this.authenticatedRequest({
      method: 'POST',
      url: '/api/v2/vpc',
      schema: DataIdResponseSchema,
      data: vpcData,
    });
  }
  deleteVpc(vpcId: number) {
    return this.authenticatedRequest({ method: 'DELETE', url: `/api/v2/vpc/${vpcId}`, schema: UnknownResponseSchema });
  }

  createAllocation(allocationData: NetrisCreateAllocationRequest) {
    return this.authenticatedRequest({
      method: 'POST',
      url: '/api/v2/ipam/allocation',
      schema: DataIdResponseSchema,
      data: allocationData,
    });
  }
  deleteAllocation(allocationId: number) {
    return this.authenticatedRequest({
      method: 'DELETE',
      url: `/api/v2/ipam/allocation/${allocationId}`,
      schema: UnknownResponseSchema,
    });
  }
  createSubnet(subnetData: NetrisCreateSubnetRequest) {
    return this.authenticatedRequest({
      method: 'POST',
      url: '/api/v2/ipam/subnet',
      schema: DataIdResponseSchema,
      data: subnetData,
    });
  }
  deleteSubnet(subnetId: number) {
    return this.authenticatedRequest({
      method: 'DELETE',
      url: `/api/v2/ipam/subnet/${subnetId}`,
      schema: UnknownResponseSchema,
    });
  }
  getSubnets(params?: NetrisSubnetQueryParams) {
    return this.authenticatedRequest({
      method: 'GET',
      url: '/api/v2/ipam/subnets',
      schema: NetrisSubnetListResponseSchema,
      params,
    });
  }
  updateSubnet(subnetId: number, subnetData: NetrisUpdateSubnetRequest) {
    return this.authenticatedRequest({
      method: 'PUT',
      url: `/api/v2/ipam/subnet/${subnetId}`,
      schema: UnknownResponseSchema,
      data: subnetData,
    });
  }

  getVnetById(id: number) {
    return this.authenticatedRequest({ method: 'GET', url: `/api/v2/vnet/${id}`, schema: VnetByIdResponseSchema });
  }
  createVnet(vnetData: NetrisCreateVnetRequest) {
    return this.authenticatedRequest({
      method: 'POST',
      url: '/api/v2/vnet',
      schema: DataIdListOrObjectResponseSchema,
      data: vnetData,
    });
  }
  updateVnet(vnetId: number, vnetData: NetrisUpdateVnetRequest) {
    return this.authenticatedRequest({
      method: 'PUT',
      url: `/api/v2/vnet/${vnetId}`,
      schema: UnknownResponseSchema,
      data: vnetData,
    });
  }
  deleteVnet(vnetId: number) {
    return this.authenticatedRequest({
      method: 'DELETE',
      url: `/api/v2/vnet/${vnetId}`,
      schema: UnknownResponseSchema,
    });
  }

  getPorts(params?: NetrisPortQueryParams) {
    return this.authenticatedRequest({ method: 'GET', url: '/api/v2/ports', schema: DataArrayResponseSchema, params });
  }
  updateServer(serverId: number, serverData: NetrisUpdateServerRequest) {
    return this.authenticatedRequest({
      method: 'PUT',
      url: `/api/v2/hw/server/${serverId}`,
      schema: UnknownResponseSchema,
      data: serverData,
    });
  }
  getHardwareById(id: number) {
    return this.authenticatedRequest({
      method: 'GET',
      url: `/api/v2/hw/${id}`,
      schema: NetrisGetHardwareResponseSchema,
    });
  }

  getServerClusterTemplates() {
    return this.authenticatedRequest({
      method: 'GET',
      url: '/api/v2/server-cluster-template',
      schema: DataArrayResponseSchema,
    });
  }
  getServerClusters() {
    return this.authenticatedRequest({ method: 'GET', url: '/api/v2/server-cluster', schema: DataArrayResponseSchema });
  }
  createServerCluster(clusterData: {
    name: string;
    admin: { id: number; name: string };
    site: { id: number; name: string };
    vpc: { id: number; name: string };
    srvClusterTemplate: {
      id: number;
      name: string;
      ipv4Gateways?: Array<{ address: string; postfix: string }>;
      ipv6Gateways?: Array<{ address: string; postfix: string }>;
    };
    tags?: string[];
    servers: Array<{ id: number; name: string; shared: boolean }>;
  }) {
    return this.authenticatedRequest({
      method: 'POST',
      url: '/api/v2/server-cluster',
      schema: DataIdResponseSchema,
      data: clusterData,
    });
  }
  updateServerCluster(
    clusterId: number,
    clusterData: {
      name?: string;
      admin?: { id: number; name: string };
      site?: { id: number; name: string };
      vpc?: { id: number; name: string };
      srvClusterTemplate?: {
        id: number;
        name: string;
        ipv4Gateways?: Array<{ address: string; postfix: string }>;
        ipv6Gateways?: Array<{ address: string; postfix: string }>;
      };
      tags?: string[];
      servers?: Array<{ id: number; name: string; shared: boolean }>;
    },
  ) {
    return this.authenticatedRequest({
      method: 'PUT',
      url: `/api/v2/server-cluster/${clusterId}`,
      schema: UnknownResponseSchema,
      data: clusterData,
    });
  }

  createNatRule(natRuleData: NetrisCreateNatRuleRequest) {
    return this.authenticatedRequest({
      method: 'POST',
      url: '/api/v2/nat',
      schema: DataIdResponseSchema,
      data: natRuleData,
    });
  }
  deleteNatRule(natRuleId: number) {
    return this.authenticatedRequest({
      method: 'DELETE',
      url: `/api/v2/nat/${natRuleId}`,
      schema: UnknownResponseSchema,
    });
  }

  createAcl(aclData: import('./netris.types').NetrisCreateAclRequest) {
    return this.authenticatedRequest({ method: 'POST', url: '/api/acl', schema: IdResponseSchema, data: aclData });
  }
  deleteAcl(aclId: number) {
    return this.authenticatedRequest({ method: 'DELETE', url: `/api/acl/${aclId}`, schema: UnknownResponseSchema });
  }
}
