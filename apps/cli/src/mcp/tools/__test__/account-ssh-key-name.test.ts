import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { registerAccountTools } from '../account.js';

async function createSshKeyTool() {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  registerAccountTools(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const { tools } = await client.listTools();
  await client.close();
  return tools.find((t) => t.name === 'create_ssh_key');
}

describe('create_ssh_key name', () => {
  it('states the plain text rule and the length bounds in the parameter schema', async () => {
    const tool = await createSshKeyTool();
    const name = tool?.inputSchema.properties?.name;

    expect(name).toMatchObject({ type: 'string', minLength: 1, maxLength: 100 });
    expect(JSON.stringify(name)).toContain('bidi control characters');
  });
});
