import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';

import { Injectable } from '@nestjs/common';
import { getErrorMessage } from '@repo/utils';

import {
  SIM_UFM_ROUTES,
  simUfmAuthorization,
  SimUfmErrorSchema,
  UFM_PLUGIN_ABSENT,
  UfmCreateConflictReplySchema,
  UfmFaultSchema,
  UfmFaultsClearedReplySchema,
  UfmSimStateSchema,
  type SimUfmRoute,
  type UfmCreateConflict,
  type UfmCreateConflictReply,
  type UfmFault,
  type UfmFaultsClearedReply,
  type UfmFaultScope,
  type UfmSimView,
} from '../contract';
import { URLS } from '../ports';
import { devenvRoot } from '../services/paths';

const TIMEOUT_MS = 5_000;

export interface UfmSimSettings {
  available: boolean;
  enabled: boolean;
  url: string;
  caFile: string | null;
  username: string;
  password: string;
}

// The file devenv/modules/ufm-sim.nix probes before it lets ufmSim.enable be set.
export function ufmPluginPresent(root = devenvRoot()): boolean {
  return existsSync(join(root, 'packages', 'plugins', 'ufm', 'test', 'stub-ufm', 'serve.ts'));
}

// Same rule and table as UfmSimSettings.enabled in apps/local-sim/scripts/local/config.py, which the seed reads.
export function ufmSimEnabled(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error(`UFM_SIM_ENABLED must be true or false, not ${JSON.stringify(raw)}`);
}

export function ufmSimSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): UfmSimSettings {
  return {
    available: ufmPluginPresent(),
    enabled: ufmSimEnabled(env.UFM_SIM_ENABLED),
    url: env.UFM_SIM_URL?.trim() || URLS.ufmSim,
    caFile: env.UFM_SIM_CA_FILE?.trim() || null,
    username: env.UFM_SIM_USERNAME ?? '',
    password: env.UFM_SIM_PASSWORD ?? '',
  };
}

type Failure = { status: 400 | 409 | 502; body: { error: string } };
type Outcome<T> = { status: 200; body: T } | Failure;

interface SimReply {
  status: number;
  body: unknown;
}

function errorText(body: unknown, status: number): string {
  const parsed = SimUfmErrorSchema.safeParse(body);
  return parsed.success ? parsed.data.error : `sim UFM answered HTTP ${status}`;
}

// The lab's window onto the ufm-sim process (modules/ufm-sim.nix): reads its /sim/state for the cockpit and relays
// fault and mode changes. It dials over https, trusting only the sim's own certificate.
@Injectable()
export class UfmSimService {
  private ca: { mtimeMs: number; pem: string } | null = null;

  constructor(private readonly settings: UfmSimSettings = ufmSimSettingsFromEnv()) {}

  async view(): Promise<UfmSimView> {
    const { available } = this.settings;
    if (!this.settings.enabled) return { available, enabled: false, url: null, state: null, readError: null };
    try {
      const reply = await this.send(SIM_UFM_ROUTES.state);
      if (reply.status !== 200) {
        return {
          available,
          enabled: true,
          url: this.settings.url,
          state: null,
          readError: errorText(reply.body, reply.status),
        };
      }
      return {
        available,
        enabled: true,
        url: this.settings.url,
        state: UfmSimStateSchema.parse(reply.body),
        readError: null,
      };
    } catch (error) {
      return { available, enabled: true, url: this.settings.url, state: null, readError: getErrorMessage(error) };
    }
  }

  addFault(fault: {
    scope: UfmFaultScope;
    status?: number;
    latencyMs?: number;
    times?: number;
  }): Promise<Outcome<UfmFault>> {
    return this.write(SIM_UFM_ROUTES.addFault, fault, (body) => UfmFaultSchema.parse(body));
  }

  clearFaults(): Promise<Outcome<UfmFaultsClearedReply>> {
    return this.write(SIM_UFM_ROUTES.clearFaults, undefined, (body) => UfmFaultsClearedReplySchema.parse(body));
  }

  setCreateConflict(mode: UfmCreateConflict): Promise<Outcome<UfmCreateConflictReply>> {
    return this.write(SIM_UFM_ROUTES.setCreateConflict, { mode }, (body) => UfmCreateConflictReplySchema.parse(body));
  }

  private async write<T>(route: SimUfmRoute, payload: unknown, parse: (body: unknown) => T): Promise<Outcome<T>> {
    if (!this.settings.enabled) {
      const error = this.settings.available
        ? 'the stack runs without the simulated UFM; set ufmSim.enable = true'
        : UFM_PLUGIN_ABSENT;
      return { status: 409, body: { error } };
    }
    let reply: SimReply;
    try {
      reply = await this.send(route, payload);
    } catch (error) {
      return { status: 502, body: { error: `sim UFM unreachable: ${getErrorMessage(error)}` } };
    }
    if (reply.status === 200) return { status: 200, body: parse(reply.body) };
    if (reply.status === 400) return { status: 400, body: { error: errorText(reply.body, reply.status) } };
    return { status: 502, body: { error: errorText(reply.body, reply.status) } };
  }

  // Keyed on mtime so a certificate generated or replaced after the lab started is still picked up.
  private async caPem(caFile: string): Promise<string> {
    const { mtimeMs } = await stat(caFile);
    if (this.ca?.mtimeMs !== mtimeMs) this.ca = { mtimeMs, pem: await readFile(caFile, 'utf8') };
    return this.ca.pem;
  }

  private async send(route: SimUfmRoute, payload?: unknown): Promise<SimReply> {
    const url = new URL(route.path, this.settings.url);
    const ca =
      url.protocol === 'https:' && this.settings.caFile !== null ? await this.caPem(this.settings.caFile) : null;
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const options = {
      method: route.method,
      headers: {
        authorization: simUfmAuthorization(this.settings.username, this.settings.password),
        accept: 'application/json',
        ...(body === undefined
          ? {}
          : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
      },
      timeout: TIMEOUT_MS,
    };
    return new Promise((resolve, reject) => {
      const onResponse = (response: IncomingMessage): void => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // a non-JSON body is reported as text
          }
          resolve({ status: response.statusCode ?? 0, body: parsed });
        });
        response.on('error', reject);
      };
      const req =
        url.protocol === 'https:'
          ? httpsRequest(
              url,
              {
                ...options,
                ...(ca === null ? {} : { ca }),
              },
              onResponse,
            )
          : httpRequest(url, options, onResponse);
      req.on('timeout', () => req.destroy(new Error(`sim UFM did not answer within ${TIMEOUT_MS} ms`)));
      req.on('error', reject);
      req.end(body);
    });
  }
}
