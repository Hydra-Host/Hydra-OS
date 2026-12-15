import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { registerAccountTools } from '../tools/account.js';
import { registerDcimTools } from '../tools/dcim.js';
import { registerDeploymentTools } from '../tools/deployments.js';
import { registerInventoryTools } from '../tools/inventory.js';
import { registerOrgTools } from '../tools/org.js';

// The agent-facing docs are hand-written against the registry and drifted when tools were retired or
// lost parameters; these checks pin them to what tools/list actually returns.

const here = dirname(fileURLToPath(import.meta.url));
const guide = readFileSync(resolve(here, '../../../../docs/content/api/ai-agents-and-mcp.mdx'), 'utf8');
const llmReference = readFileSync(resolve(here, '../../../LLM_CLI_REFERENCE.md'), 'utf8');

const categories = {
  Deployments: registerDeploymentTools,
  Marketplace: registerInventoryTools,
  DCIM: registerDcimTools,
  Organization: registerOrgTools,
  Account: registerAccountTools,
} satisfies Record<string, (server: McpServer) => void>;

async function listTools(register: Array<(server: McpServer) => void>) {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  for (const fn of register) fn(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const { tools } = await client.listTools();
  await client.close();
  return tools;
}

function statedCount(pattern: RegExp): number {
  const match = guide.match(pattern);
  if (!match?.[1]) throw new Error(`guide does not match ${pattern}`);
  return Number.parseInt(match[1], 10);
}

const JsonObject = z.record(z.string(), z.unknown());

function documentedMcpParameters(): Map<string, string[]> {
  const params = new Map<string, string[]>();
  const lines = llmReference.split('\n');
  let inMcpSection = false;
  let tool: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.startsWith('## ')) {
      inMcpSection = line.startsWith('## MCP Tools');
      tool = undefined;
      continue;
    }
    if (!inMcpSection) continue;
    const heading = line.match(/^### `([a-z_]+)`/);
    if (heading?.[1]) {
      tool = heading[1];
      params.set(tool, []);
      continue;
    }
    if (tool && line === '**Parameters:**') {
      const start = lines.indexOf('```json', i);
      const end = lines.indexOf('```', start + 1);
      params.set(tool, Object.keys(JsonObject.parse(JSON.parse(lines.slice(start + 1, end).join('\n')))));
      i = end;
    }
  }
  return params;
}

describe('ai-agents-and-mcp.mdx tool counts', () => {
  it('states the total that tools/list returns, in the description, the intro and the coverage table', async () => {
    const total = (await listTools(Object.values(categories))).length;

    expect(statedCount(/gives Claude or any MCP client (\d+) tools/)).toBe(total);
    expect(statedCount(/exposes (\d+) infrastructure tools/)).toBe(total);
    expect(statedCount(/The (\d+) tools cover these categories/)).toBe(total);
  });

  it.each(Object.entries(categories))(
    'states the %s row count that its registrar registers',
    async (name, register) => {
      const registered = (await listTools([register])).length;

      expect(statedCount(new RegExp(`^\\| ${name}\\s+\\| (\\d+)\\s+\\|`, 'm'))).toBe(registered);
    },
  );
});

describe('LLM_CLI_REFERENCE.md MCP tool parameters', () => {
  it('documents only parameters that each tool inputSchema accepts', async () => {
    const tools = new Map((await listTools(Object.values(categories))).map((t) => [t.name, t]));
    const documented = documentedMcpParameters();

    expect(documented.size).toBeGreaterThan(0);
    expect([...documented.keys()].filter((name) => !tools.has(name))).toEqual([]);
    const unknown: Record<string, string[]> = {};
    for (const [name, params] of documented) {
      const accepted = Object.keys(tools.get(name)?.inputSchema.properties ?? {});
      const extra = params.filter((p) => !accepted.includes(p));
      if (extra.length > 0) unknown[name] = extra;
    }
    expect(unknown).toEqual({});
  });
});
