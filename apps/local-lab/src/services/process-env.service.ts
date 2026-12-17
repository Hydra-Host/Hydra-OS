import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { load as loadYaml } from 'js-yaml';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';

import { getErrorMessage, isRecord } from '@repo/utils';
import { parseBoundary, RenderedConfigSchema, type RenderedConfig } from '../common/pc-schemas';
import { fingerprintSecret, isSecretKey, looksLikeDsn, maskDsn } from '../common/redact';
import type { ProcessEnv } from '../contract';
import { parseEnvEntries } from './env-entries';
import { ProcessComposeClient } from './process-compose.client';
import { RenderedConfigService } from './rendered-config.service';

function maskEnvValue(key: string, value: string): string {
  if (isSecretKey(key)) return '***';
  if (looksLikeDsn(value)) return maskDsn(value);
  return value;
}

export function displayEnvValue(key: string, value: string, reveal: boolean): string {
  if (!reveal) return maskEnvValue(key, value);
  return isSecretKey(key) ? fingerprintSecret(value) : looksLikeDsn(value) ? maskDsn(value) : value;
}

export interface ProcFs {
  children(pid: number): number[];
  comm(pid: number): string | null;
  socketInodes(pid: number): Set<string>;
  listenInodes(port: number): Set<string>;
  environ(pid: number): string;
}

const readOr = <T>(read: () => T, fallback: T): T => {
  try {
    return read();
  } catch {
    return fallback;
  }
};

const TCP_LISTEN = '0A';

function listenInodesIn(table: string, port: number): string[] {
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  return table
    .split('\n')
    .slice(1)
    .map((row) => row.trim().split(/\s+/))
    .filter((cols) => cols[3] === TCP_LISTEN && cols[1]?.split(':')[1] === hexPort && cols[9] && cols[9] !== '0')
    .map((cols) => cols[9]);
}

// environ throws so a caller can tell an unreadable (sudo-owned) process from an empty env.
export const LINUX_PROCFS: ProcFs = {
  children: (pid) =>
    readOr(
      () =>
        readdirSync(`/proc/${pid}/task`).flatMap((tid) =>
          readOr(() => readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8'), '')
            .split(/\s+/)
            .filter(Boolean)
            .map((c) => parseInt(c, 10)),
        ),
      [],
    ),
  comm: (pid) => readOr(() => readFileSync(`/proc/${pid}/comm`, 'utf8').trim() || null, null),
  socketInodes: (pid) =>
    new Set(
      readOr(() => readdirSync(`/proc/${pid}/fd`), []).flatMap((fd) => {
        const m = /^socket:\[(\d+)\]$/.exec(readOr(() => readlinkSync(`/proc/${pid}/fd/${fd}`), ''));
        return m ? [m[1]] : [];
      }),
    ),
  listenInodes: (port) =>
    new Set(
      ['/proc/net/tcp', '/proc/net/tcp6'].flatMap((f) =>
        listenInodesIn(
          readOr(() => readFileSync(f, 'utf8'), ''),
          port,
        ),
      ),
    ),
  environ: (pid) => readFileSync(`/proc/${pid}/environ`, 'utf8'),
};

export const WRAPPER_COMMS = new Set(['devenv-tasks', 'bash', 'sh', 'sleep']);

// a supervisor keeps the workload and a looping sleep side by side, so a single-child walk stops at bash.
export function resolveLivePid(rootPid: number, port: number | null, fs: ProcFs): { pid: number; comm: string | null } {
  const order: number[] = [];
  const seen = new Set<number>();
  for (const queue = [rootPid]; queue.length > 0;) {
    const pid = queue.shift();
    if (pid === undefined || seen.has(pid)) continue;
    seen.add(pid);
    order.push(pid);
    queue.push(...fs.children(pid));
  }
  const listening = port === null ? new Set<string>() : fs.listenInodes(port);
  const listener = listening.size
    ? order.find((pid) => [...fs.socketInodes(pid)].some((inode) => listening.has(inode)))
    : undefined;
  const pid =
    listener ??
    order.slice(1).find((p) => {
      const comm = fs.comm(p);
      return comm !== null && !WRAPPER_COMMS.has(comm);
    }) ??
    rootPid;
  return { pid, comm: fs.comm(pid) };
}

export interface LiveProcessEnv {
  pid: number;
  comm: string | null;
  env: Map<string, string>;
}

@Injectable()
export class ProcessEnvService {
  private readonly log = new Logger(ProcessEnvService.name);

  constructor(
    private readonly pc: ProcessComposeClient,
    private readonly rendered: RenderedConfigService,
  ) {}

  private async pidOf(name: string): Promise<number | null> {
    try {
      const procs = await this.pc.list();
      const p = procs.find((x) => x.name === name);
      const running = (p?.status ?? '').toLowerCase() === 'running';
      return p && running && typeof p.pid === 'number' && p.pid > 0 ? p.pid : null;
    } catch {
      return null;
    }
  }

  /** The env of the process serving `name` (the `port` listener, else the first non-wrapper descendant).
   *  Null when the process is not running; rejects when its environ is unreadable. */
  async liveEnv(name: string, port: number | null): Promise<LiveProcessEnv | null> {
    const root = await this.pidOf(name);
    if (!root) return null;
    const { pid, comm } = resolveLivePid(root, port, LINUX_PROCFS);
    return { pid, comm, env: parseEnvEntries(LINUX_PROCFS.environ(pid).split('\0')) };
  }

  async getProcessEnv(name: string, reveal: boolean): Promise<ProcessEnv | null> {
    // Keep the Zod parse inside the try: an unreadable or malformed config is "unavailable" → 503,
    // not a generic 500.
    let doc: RenderedConfig;
    try {
      const cfgPath = await this.rendered.renderedConfigPath();
      doc = parseBoundary(
        RenderedConfigSchema,
        loadYaml(readFileSync(cfgPath, 'utf8')),
        'rendered config (process env)',
      );
    } catch (e) {
      this.log.warn(`getProcessEnv: rendered config unavailable — ${getErrorMessage(e)}`);
      throw new ServiceUnavailableException(`rendered config unavailable: ${getErrorMessage(e)}`);
    }
    const proc = doc.processes?.[name];
    if (!proc) return null;
    const configured = parseEnvEntries(proc.environment ?? []);

    let source: 'configured' | 'live' = 'configured';
    let note: string | undefined;
    let live: LiveProcessEnv | null = null;
    if (process.platform !== 'linux') {
      note = 'live env (/proc) is Linux-only — showing the configured process-compose env';
    } else {
      const configuredPort = parseInt(configured.get('PORT') ?? '', 10);
      const port = proc.readiness_probe?.http_get?.port ?? (Number.isInteger(configuredPort) ? configuredPort : null);
      try {
        live = await this.liveEnv(name, port);
        if (live) source = 'live';
        else note = 'process not running — showing the configured process-compose env';
      } catch (e) {
        const code = isRecord(e) && typeof e.code === 'string' ? e.code : 'error';
        note = `live env unavailable (${code}) — showing the configured process-compose env`;
      }
    }

    const effective = live?.env ?? configured;
    const driftKeys: string[] = [];
    const vars = [...effective.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => {
        const inConfig = configured.has(key);
        if (live && inConfig && configured.get(key) !== value) driftKeys.push(key);
        return {
          key,
          value: displayEnvValue(key, value, reveal),
          secret: isSecretKey(key) || looksLikeDsn(value),
          origin: inConfig ? ('process' as const) : ('live-only' as const),
        };
      });
    return {
      name,
      source,
      note,
      livePid: live?.pid,
      liveComm: live?.comm ?? undefined,
      vars,
      driftKeys: driftKeys.length ? driftKeys.sort() : undefined,
    };
  }
}
