import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../core/client.js', () => ({
  getAuthenticatedClient: vi.fn(() => ({})),
  createCliClient: vi.fn(),
  createMcpClient: vi.fn(),
  createBridgeClient: vi.fn(),
  getAuthenticatedMcpClient: vi.fn(),
}));

// ora writes progress to stderr, which would sit next to the deprecation notice this spec reads.
vi.mock('../../../ui/spinner.js', () => ({
  startSpinner: () => ({ stop: () => undefined, fail: () => undefined }),
}));

const { registerZctrlsCommand } = await import('../zctrls.js');

const LIST_BODY = {
  data: [
    {
      id: 'zc-1',
      name: 'zc-one',
      status: 'ACTIVE',
      type: 'managed',
      datacenter: { id: 'dc-1', name: 'Arizona' },
      zone: { id: 'z-1', name: 'dc1' },
      interfaces: [{ name: 'eth0' }],
    },
  ],
  meta: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
};

const DETAIL_BODY = {
  id: 'zc-1',
  name: 'zc-one',
  status: 'ACTIVE',
  type: 'managed',
  datacenter: { id: 'dc-1', name: 'Arizona' },
  zone: { id: 'z-1', name: 'dc1' },
  interfaces: [],
};

const client = await import('../../../core/client.js');
const getClient = vi.mocked(client.getAuthenticatedClient);

async function run(words: string[]): Promise<{ stdout: string; stderr: string }> {
  const out = { stdout: '', stderr: '' };
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out.stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    out.stderr += String(chunk);
    return true;
  });
  vi.spyOn(console, 'log').mockImplementation((...args) => {
    out.stdout += args.join(' ') + '\n';
  });

  const program = new Command().name('hydraos');
  program.exitOverride();
  const dcim = program.command('dcim');
  registerZctrlsCommand(dcim);
  await program.parseAsync(words, { from: 'user' });
  return out;
}

describe('dcim zctrls', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    getClient.mockImplementation(
      () =>
        ({
          getZctrls: vi.fn().mockResolvedValue({ status: 200, body: LIST_BODY }),
          getZctrlById: vi.fn().mockResolvedValue({ status: 200, body: DETAIL_BODY }),
        }) as never,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists through the canonical name and says nothing on stderr', async () => {
    const { stdout, stderr } = await run(['dcim', 'zctrls', '--json']);

    expect(JSON.parse(stdout)).toEqual({
      data: [
        {
          id: 'zc-1',
          name: 'zc-one',
          status: 'ACTIVE',
          type: 'managed',
          datacenterName: 'Arizona',
          zoneName: 'dc1',
          interfaceCount: 1,
        },
      ],
      meta: LIST_BODY.meta,
    });
    expect(stderr).toBe('');
  });

  it('serves the same JSON from the retired name and names the replacement on stderr', async () => {
    const canonical = await run(['dcim', 'zctrls', '--json']);
    vi.restoreAllMocks();
    const retired = await run(['dcim', 'bridges', '--json']);

    expect(retired.stdout).toBe(canonical.stdout);
    expect(retired.stderr).toBe('  Deprecated: "hydraos dcim bridges" is retired. Use "hydraos dcim zctrls".\n');
  });

  it('keeps the detail output identical through both names', async () => {
    const canonical = await run(['dcim', 'zctrls', 'zc-1', '--json']);
    vi.restoreAllMocks();
    const retired = await run(['dcim', 'bridges', 'zc-1', '--json']);

    expect(retired.stdout).toBe(canonical.stdout);
    expect(JSON.parse(retired.stdout)).toEqual(DETAIL_BODY);
    expect(retired.stderr).toContain('"hydraos dcim bridges" is retired');
  });

  it('prints the notice once when the retired name is used with a positional', async () => {
    const { stderr } = await run(['dcim', 'bridges', 'zc-1', '--json']);

    expect(stderr.match(/is retired/g)).toHaveLength(1);
  });
});
