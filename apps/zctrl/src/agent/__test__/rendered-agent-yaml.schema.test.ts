// Renders agent.yaml through both zone controller render paths (initrd build, SSH upgrade) and parses it the way the
// agent's loadConfig does: js-yaml, then the shared AgentConfig schema.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentConfig } from '@repo/zctrl-agent-protocol';

import {
  createTemplateEnvironment,
  renderTemplateKeepTrailingNewline,
} from '../../initrd/hydraos-discovery-initrd.service.js';
import { getInitrdConfig, resetInitrdConfigForTests } from '../../initrd/initrd.config.js';
import { renderAgentYaml } from '../upgrade/agent-yaml-renderer.js';

const ENV_KEYS = [
  'BROKKR_ZONE_ID',
  'LOG_LEVEL',
  'GRPC_INSECURE',
  'LOCAL_SIMULATION_ENABLED',
  'BRIDGE_GRPC_DIALBACK_HOST',
  'ENVIRONMENT',
] as const;

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env['BROKKR_ZONE_ID'] = '00000000-0000-4000-8000-000000000001';
  resetInitrdConfigForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetInitrdConfigForTests();
});

function parseAsAgent(rendered: string): AgentConfig {
  return AgentConfig.parse(load(rendered));
}

function strippedKeys(raw: unknown, parsed: unknown, path = ''): string[] {
  if (Array.isArray(raw) && Array.isArray(parsed)) {
    return raw.flatMap((item, i) => strippedKeys(item, parsed[i], `${path}[${i}]`));
  }
  if (raw === null || typeof raw !== 'object' || parsed === null || typeof parsed !== 'object') return [];
  return Object.entries(raw).flatMap(([key, value]) =>
    key in parsed
      ? strippedKeys(value, Object.getOwnPropertyDescriptor(parsed, key)?.value, `${path}.${key}`)
      : [`${path}.${key}`],
  );
}

async function renderInitrd(vars: Record<string, unknown>): Promise<string> {
  const template = resolve(getInitrdConfig().assetsDir, 'initrd/brokkr-discovery/brokkr/opt/brokkr/agent.yaml.njk');
  return renderTemplateKeepTrailingNewline(createTemplateEnvironment(), await readFile(template, 'utf-8'), vars);
}

const ZCTRL_LISTS = [['zctrl-zone-0:443'], ['zctrl-zone-0:9082', 'zctrl-zone-1:9083']];

describe('agent.yaml rendered by the SSH upgrade path', () => {
  it.each([
    ['trace', 'trace'],
    ['debug', 'debug'],
    ['info', 'info'],
    ['warning', 'warn'],
    ['warn', 'warn'],
    ['error', 'error'],
  ])('parses with LOG_LEVEL=%s as agent log level %s', async (logLevel, agentLevel) => {
    vi.stubEnv('LOG_LEVEL', logLevel);
    resetInitrdConfigForTests();

    const rendered = await renderAgentYaml({
      deviceId: 'dev-1',
      zctrlAddresses: ['zctrl-zone-0:443'],
      agentToken: 'tok-1',
      jobId: 'job-1',
    });

    expect(parseAsAgent(rendered).agent.log_level).toBe(agentLevel);
  });

  it.each(
    ZCTRL_LISTS.flatMap((zctrls) =>
      [false, true].flatMap((insecure) => ['', 'dialback.example'].map((dialback) => ({ zctrls, insecure, dialback }))),
    ),
  )('parses with every rendered key known to the schema for %o', async ({ zctrls, insecure, dialback }) => {
    vi.stubEnv('GRPC_INSECURE', String(insecure));
    vi.stubEnv('BRIDGE_GRPC_DIALBACK_HOST', dialback);
    resetInitrdConfigForTests();

    const rendered = await renderAgentYaml({
      deviceId: 'dev-1',
      zctrlAddresses: zctrls,
      agentToken: 'tok-1',
      jobId: 'j',
    });
    const config = parseAsAgent(rendered);

    expect(strippedKeys(load(rendered), config)).toEqual([]);
    expect(config.device_id).toBe('dev-1');
    expect(config.zone_id).toBe('00000000-0000-4000-8000-000000000001');
    expect(config.insecure).toBe(insecure);
    expect(config.auth).toEqual({ token: 'tok-1' });
    expect(config.tls.reject_unauthorized).toBe(true);
    expect(config.bridges.map((b) => b.address)).toEqual(zctrls);
    expect(config.bridges.map((b) => b.grpc_address)).toEqual(
      zctrls.map((z) =>
        dialback === '' ? undefined : `${insecure ? 'http' : 'https'}://${dialback}:${z.split(':')[1]}`,
      ),
    );
  });

  it('renders a file the schema rejects when the zone controller list is empty', async () => {
    const rendered = await renderAgentYaml({ deviceId: 'dev-1', zctrlAddresses: [], agentToken: 'tok-1', jobId: 'j' });

    const result = AgentConfig.safeParse(load(rendered));

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([['bridges']]);
  });
});

describe('agent.yaml rendered by the initrd build path', () => {
  const base = { device_id: 'dev-1', zone_id: 'zone-1', log_level: 'info', telemetry_traces_enabled: false };

  it.each(
    ZCTRL_LISTS.flatMap((bridges) =>
      [{ agent_token: 'brk_agent_tok' }, { agent_bootstrap_token_file: '/opt/brokkr/bootstrap.token' }].flatMap(
        (auth) => [undefined, 'dialback.example'].map((grpc_dialback_host) => ({ bridges, auth, grpc_dialback_host })),
      ),
    ),
  )('parses with every rendered key known to the schema for %o', async ({ bridges, auth, grpc_dialback_host }) => {
    const rendered = await renderInitrd({ ...base, ...auth, bridges, insecure: false, grpc_dialback_host });
    const config = parseAsAgent(rendered);

    expect(strippedKeys(load(rendered), config)).toEqual([]);
    expect(config.auth).toEqual(
      'agent_token' in auth ? { token: auth.agent_token } : { bootstrap_token_file: auth.agent_bootstrap_token_file },
    );
    expect(config.bridges.map((b) => b.address)).toEqual(bridges);
    expect(config.bridges.every((b) => (b.grpc_address === undefined) === (grpc_dialback_host === undefined))).toBe(
      true,
    );
    expect(config.tls.reject_unauthorized).toBe(true);
    expect(config.insecure).toBe(false);
  });

  it('renders a file the schema rejects when the zone controller list is empty', async () => {
    const rendered = await renderInitrd({ ...base, agent_token: 'brk_agent_tok', bridges: [], insecure: false });

    const result = AgentConfig.safeParse(load(rendered));

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([['bridges']]);
  });
});
