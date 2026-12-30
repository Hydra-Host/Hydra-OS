import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { load } from 'js-yaml';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { AgentConfig } from '@repo/zctrl-agent-protocol';

import { NIL_DEVICE_ID } from '../../common/redis/redis-keys.js';
import { getLogger } from '../../logger/logger.service.js';
import type { ZctrlRegistrySnapshot } from '../../zctrl-network/zctrl-registry-reader.js';
import { CommonInitrdUtils, InitrdBuildError } from '../common-utils.js';
import { HydraOsDiscoveryInitrdService } from '../hydraos-discovery-initrd.service.js';
import { resetInitrdConfigForTests } from '../initrd.config.js';

vi.mock('../ssh-key.service.js', () => ({
  createSshKeyService: vi.fn(async () => ({
    getZctrlSshKeys: async () => ['ssh-ed25519 BRIDGEADMINKEY admin'],
  })),
}));

const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ['BROKKR_ZONE_ID', 'BRIDGE_URL', 'ENVIRONMENT', 'LOCAL_SIMULATION_ENABLED']) {
    savedEnv[key] = process.env[key];
  }
  process.env.BROKKR_ZONE_ID = '00000000-0000-4000-8000-000000000001';
  process.env.BRIDGE_URL = 'https://bridge.example.com';
  delete process.env.LOCAL_SIMULATION_ENABLED;
  resetInitrdConfigForTests();
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetInitrdConfigForTests();
});

interface FakeDeps {
  fetchLiveNetplanForInitrd: Mock<(...args: any[]) => any>;
  createZctrlIpResolutionService: Mock<(...args: any[]) => any>;
  getZctrlHostsEntriesForClient: Mock<(...args: any[]) => any>;
  getAllZctrlHostnames: Mock<(...args: any[]) => any>;
  getZctrlRegistrySnapshot: Mock<(...args: any[]) => any>;
  agentTokens: {
    mintOrReuseDevice: Mock<(...args: any[]) => any>;
    mintOrReuseDiscovery: Mock<(...args: any[]) => any>;
  };
  agentBootstrap?: boolean;
}

function makeDeps(overrides: Partial<FakeDeps> = {}): FakeDeps {
  return {
    fetchLiveNetplanForInitrd:
      overrides.fetchLiveNetplanForInitrd ?? vi.fn(async () => 'version: 2\nethernets:\n  eth0:\n    dhcp4: true'),
    createZctrlIpResolutionService:
      overrides.createZctrlIpResolutionService ??
      vi.fn(async () => ({
        getZctrlIpForDevice: async () => '10.0.0.1',
        getZctrlIpForHostsFile: async () => '10.0.0.1',
        resolveZctrlIpForDevice: async () => ({ ip: '10.0.0.1', authoritative: true }),
      })),
    getZctrlHostsEntriesForClient:
      overrides.getZctrlHostsEntriesForClient ??
      vi.fn(async () => [
        ['10.0.0.231', 'zctrl-0-0-1-231'],
        ['10.0.0.232', 'zctrl-0-0-1-232'],
      ]),
    getAllZctrlHostnames: overrides.getAllZctrlHostnames ?? vi.fn(async () => ['zctrl-zone-0']),
    getZctrlRegistrySnapshot: overrides.getZctrlRegistrySnapshot ?? vi.fn(async () => []),
    agentTokens: overrides.agentTokens ?? {
      mintOrReuseDevice: vi.fn(async () => 'test-agent-token'),
      mintOrReuseDiscovery: vi.fn(async () => 'test-agent-token'),
    },
    agentBootstrap: overrides.agentBootstrap,
  };
}

function asMutable(service: HydraOsDiscoveryInitrdService) {
  return service as unknown as {
    collectTemplateVariables(
      deviceData: Record<string, unknown> | null,
      deviceId: string,
      jobId: string,
      clientIp: string,
      rescueKeys?: string | null,
    ): Promise<Record<string, unknown>>;
    renderAllTemplates(initrdDir: string, templateVars: Record<string, unknown>): Promise<void>;
  };
}

describe('HydraOsDiscoveryInitrdService.collectTemplateVariables — phone-home omission', () => {
  it('omits phone-home creds and uses the first static address with zctrl matches', async () => {
    const getZctrlHostsEntriesForClient = vi.fn(async (clientIp: string) =>
      clientIp === '172.16.8.11'
        ? [
            ['10.0.0.231', 'zctrl-0-0-1-231'],
            ['10.0.0.232', 'zctrl-0-0-1-232'],
          ]
        : [],
    );
    const deps = makeDeps({
      fetchLiveNetplanForInitrd: vi.fn(
        async () => `network:
  version: 2
  ethernets:
    eth0:
      addresses:
        - 172.16.8.10/24
        - 172.16.8.11/24
        - 172.16.8.12/24
`,
      ),
      getZctrlHostsEntriesForClient,
    });
    const service = new HydraOsDiscoveryInitrdService('test-job', deps);

    const templateVars = await asMutable(service).collectTemplateVariables(
      {
        status: 'active',
        platform_slug: 'dell-r740',
        tenant_id: 1,
        site_id: 2,
        location_id: 3,
        netplan: 'version: 2\nethernets:\n  eth0:\n    dhcp4: true',
      },
      '42',
      'test-job',
      '192.0.2.50',
    );

    expect(templateVars).not.toHaveProperty('phone_home_cipher');
    expect(templateVars).not.toHaveProperty('phone_home_signature');
    expect(templateVars).not.toHaveProperty('phone_home_endpoint');
    expect(templateVars.agent_token).toBe('test-agent-token');
    expect(templateVars.zone_id).toBe('00000000-0000-4000-8000-000000000001');
    expect(templateVars.bridge_hosts).toEqual([
      { ip: '10.0.0.231', hostname: 'zctrl-0-0-1-231' },
      { ip: '10.0.0.232', hostname: 'zctrl-0-0-1-232' },
    ]);
    expect(getZctrlHostsEntriesForClient).toHaveBeenCalledTimes(2);
    expect(getZctrlHostsEntriesForClient).toHaveBeenNthCalledWith(1, '172.16.8.10', 'test-job', '10.0.0.1');
    expect(getZctrlHostsEntriesForClient).toHaveBeenNthCalledWith(2, '172.16.8.11', 'test-job', '10.0.0.1');
    expect(deps.agentTokens.mintOrReuseDevice).toHaveBeenCalledWith('42', 'test-job');
  });

  it('queries every valid static address before it uses the client address', async () => {
    const getZctrlHostsEntriesForClient = vi.fn(
      async (clientIp: string): Promise<ReadonlyArray<readonly [string, string]>> =>
        clientIp === '192.0.2.50' ? [['10.0.0.231', 'zctrl-0-0-1-231']] : [],
    );
    const deps = makeDeps({
      fetchLiveNetplanForInitrd: vi.fn(
        async () => `network:
  version: 2
  ethernets:
    eth0:
      addresses: [192.0.2.10/24, invalid]
  bonds:
    bond0:
      addresses: [198.51.100.20/24]
  vlans:
    vlan10:
      addresses: [203.0.113.30/24]
`,
      ),
      getZctrlHostsEntriesForClient,
    });
    const service = new HydraOsDiscoveryInitrdService('test-job', deps);

    const templateVars = await asMutable(service).collectTemplateVariables(null, '42', 'test-job', '192.0.2.50');

    expect(templateVars.bridge_hosts).toEqual([{ ip: '10.0.0.231', hostname: 'zctrl-0-0-1-231' }]);
    expect(getZctrlHostsEntriesForClient.mock.calls.map(([address]) => address)).toEqual([
      '192.0.2.10',
      '198.51.100.20',
      '203.0.113.30',
      '192.0.2.50',
    ]);
  });

  it('uses the client address when the netplan has no usable static addresses', async () => {
    const deps = makeDeps({
      fetchLiveNetplanForInitrd: vi.fn(
        async () => `network:
  version: 2
  ethernets:
    eth0:
      dhcp4: true
      addresses: [invalid, 999.0.0.1/24]
`,
      ),
    });
    const service = new HydraOsDiscoveryInitrdService('test-job', deps);

    const templateVars = await asMutable(service).collectTemplateVariables(
      {
        status: 'active',
        platform_slug: 'dell-r740',
        tenant_id: 1,
        site_id: 2,
        location_id: 3,
        netplan: '',
      },
      '42',
      'test-job',
      '192.0.2.50',
    );

    expect(templateVars.bridge_hosts).toEqual([
      { ip: '10.0.0.231', hostname: 'zctrl-0-0-1-231' },
      { ip: '10.0.0.232', hostname: 'zctrl-0-0-1-232' },
    ]);
    expect(deps.getZctrlHostsEntriesForClient).toHaveBeenCalledWith('192.0.2.50', 'test-job', '10.0.0.1');
  });
});

describe('HydraOsDiscoveryInitrdService.collectTemplateVariables — routed peer fallback', () => {
  const ROUTED_NETPLAN = `network:
  version: 2
  ethernets:
    eth0:
      addresses:
        - 10.9.0.210/30
`;

  const SITE_SNAPSHOT: ZctrlRegistrySnapshot = [
    [
      'zctrl-2247-334-242-3427',
      [
        { iface: 'eth3', subnet: '10.2.0.0/16', ip: '10.2.0.2' },
        { iface: 'eth4', subnet: '10.100.0.0/16', ip: '10.100.0.1' },
      ],
    ],
    ['zctrl-2247-334-242-3428', [{ iface: 'eth3', subnet: '10.2.0.0/16', ip: '10.2.0.3' }]],
  ];

  function routedDeps(zctrlIp: { ip: string; authoritative: boolean }, snapshot: ZctrlRegistrySnapshot) {
    const getZctrlHostsEntriesForClient = vi.fn(
      async (_clientIp: string, _jobId: string, fallbackAddr?: string | null) =>
        fallbackAddr === '10.2.0.2'
          ? [
              ['10.2.0.2', 'zctrl-2247-334-242-3427'],
              ['10.2.0.3', 'zctrl-2247-334-242-3428'],
            ]
          : [['10.100.0.1', 'zctrl-2247-334-242-3427']],
    );
    const deps = makeDeps({
      fetchLiveNetplanForInitrd: vi.fn(async () => ROUTED_NETPLAN),
      createZctrlIpResolutionService: vi.fn(async () => ({
        getZctrlIpForDevice: async () => zctrlIp.ip,
        getZctrlIpForHostsFile: async () => zctrlIp.ip,
        resolveZctrlIpForDevice: async () => zctrlIp,
      })),
      getZctrlHostsEntriesForClient,
      getZctrlRegistrySnapshot: vi.fn(async () => snapshot),
    });
    return { deps, getZctrlHostsEntriesForClient };
  }

  function partialWarnings(warning: Mock<(...args: any[]) => any>): string[] {
    return warning.mock.calls.map(([msg]) => String(msg)).filter((msg) => msg.startsWith('Partial bridge_hosts'));
  }

  it('passes an authoritative zctrl IP as the peer fallback and lists both zone controllers', async () => {
    const warning = vi.spyOn(getLogger(), 'warning');
    try {
      const { deps, getZctrlHostsEntriesForClient } = routedDeps(
        { ip: '10.2.0.2', authoritative: true },
        SITE_SNAPSHOT,
      );
      const service = new HydraOsDiscoveryInitrdService('test-job', deps);

      const templateVars = await asMutable(service).collectTemplateVariables(null, '42', 'test-job', '10.9.0.210');

      expect(templateVars.bridge_ip).toBe('10.2.0.2');
      expect(getZctrlHostsEntriesForClient).toHaveBeenNthCalledWith(1, '10.9.0.210', 'test-job', '10.2.0.2');
      expect(templateVars.bridge_hosts).toEqual([
        { ip: '10.2.0.2', hostname: 'zctrl-2247-334-242-3427' },
        { ip: '10.2.0.3', hostname: 'zctrl-2247-334-242-3428' },
      ]);
      expect(partialWarnings(warning)).toEqual([]);
    } finally {
      warning.mockRestore();
    }
  });

  it('skips the peer fallback for a non-authoritative zctrl IP and names the missing zone controller', async () => {
    const warning = vi.spyOn(getLogger(), 'warning');
    try {
      const { deps, getZctrlHostsEntriesForClient } = routedDeps(
        { ip: '192.168.105.33', authoritative: false },
        SITE_SNAPSHOT,
      );
      const service = new HydraOsDiscoveryInitrdService('test-job', deps);

      const templateVars = await asMutable(service).collectTemplateVariables(null, '42', 'test-job', '10.9.0.210');

      expect(templateVars.bridge_ip).toBe('192.168.105.33');
      expect(getZctrlHostsEntriesForClient).toHaveBeenCalledTimes(1);
      expect(getZctrlHostsEntriesForClient).toHaveBeenCalledWith('10.9.0.210', 'test-job', null);
      expect(templateVars.bridge_hosts).toEqual([{ ip: '10.100.0.1', hostname: 'zctrl-2247-334-242-3427' }]);
      const warnings = partialWarnings(warning);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('zctrl-2247-334-242-3428');
      expect(warnings[0]).not.toContain('zctrl-2247-334-242-3427');
    } finally {
      warning.mockRestore();
    }
  });

  it('does not warn for a non-authoritative zctrl IP when no eligible zone controller is missing', async () => {
    const warning = vi.spyOn(getLogger(), 'warning');
    try {
      const snapshot: ZctrlRegistrySnapshot = [
        ...SITE_SNAPSHOT.slice(0, 1),
        ['zctrl-2247-334-242-3428', [{ iface: 'wt0', subnet: '100.125.0.0/16', ip: '100.125.9.9' }]],
      ];
      const { deps } = routedDeps({ ip: '192.168.105.33', authoritative: false }, snapshot);
      const service = new HydraOsDiscoveryInitrdService('test-job', deps);

      const templateVars = await asMutable(service).collectTemplateVariables(null, '42', 'test-job', '10.9.0.210');

      expect(templateVars.bridge_hosts).toEqual([{ ip: '10.100.0.1', hostname: 'zctrl-2247-334-242-3427' }]);
      expect(partialWarnings(warning)).toEqual([]);
    } finally {
      warning.mockRestore();
    }
  });
});

describe('HydraOsDiscoveryInitrdService.collectTemplateVariables — NIL commissioning token', () => {
  it('mints a MAC-keyed discovery token when the NIL build carries a MAC', async () => {
    const deps = makeDeps();
    const service = new HydraOsDiscoveryInitrdService('test-job', deps);

    const templateVars = await asMutable(service).collectTemplateVariables(
      { id: NIL_DEVICE_ID, mac: 'AA:BB:CC:DD:EE:FF' },
      NIL_DEVICE_ID,
      'test-job',
      '192.0.2.50',
    );

    expect(templateVars.agent_token).toBe('test-agent-token');
    expect(deps.agentTokens.mintOrReuseDiscovery).toHaveBeenCalledWith('aa:bb:cc:dd:ee:ff', 'test-job');
    expect(deps.agentTokens.mintOrReuseDevice).not.toHaveBeenCalled();
  });

  it('PXE-01: mints an anonymous NIL-keyed discovery token when no MAC is present', async () => {
    const deps = makeDeps();
    const service = new HydraOsDiscoveryInitrdService('test-job', deps);

    const templateVars = await asMutable(service).collectTemplateVariables(
      { id: NIL_DEVICE_ID },
      NIL_DEVICE_ID,
      'test-job',
      '192.0.2.50',
    );

    expect(templateVars.agent_token).toBe('test-agent-token');
    expect(deps.agentTokens.mintOrReuseDiscovery).toHaveBeenCalledWith(NIL_DEVICE_ID, 'test-job');
    expect(deps.agentTokens.mintOrReuseDevice).not.toHaveBeenCalled();
  });

  it('still surfaces a non-string MAC as a TypeError', async () => {
    const deps = makeDeps();
    const service = new HydraOsDiscoveryInitrdService('test-job', deps);

    await expect(
      asMutable(service).collectTemplateVariables(
        { id: NIL_DEVICE_ID, mac: 12345 },
        NIL_DEVICE_ID,
        'test-job',
        '192.0.2.50',
      ),
    ).rejects.toBeInstanceOf(TypeError);
  });
});

describe('HydraOsDiscoveryInitrdService.renderAllTemplates — bin script permissions', () => {
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'render-tests-'));
  });

  afterAll(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function fresh(name: string): Promise<string> {
    const dir = join(tmpRoot, `${name}-${Math.random().toString(36).slice(2)}`);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  it('writes 0o755 to extensionless bin scripts and strips the .njk source', async () => {
    const service = new HydraOsDiscoveryInitrdService('test-job', makeDeps(), new CommonInitrdUtils('test-job'));
    const root = await fresh('bin-noext');
    const binDir = join(root, 'usr', 'local', 'bin');
    await mkdir(binDir, { recursive: true });
    const templateFile = join(binDir, 'my-script.njk');
    await writeFile(templateFile, '{{ body }}');

    await asMutable(service).renderAllTemplates(root, { body: '#!/bin/bash\necho hello' });

    const outputFile = join(binDir, 'my-script');
    expect(await readFile(outputFile, 'utf8')).toBe('#!/bin/bash\necho hello');
    const mode = (await stat(outputFile)).mode & 0o777;
    expect(mode).toBe(0o755);
    await expect(stat(templateFile)).rejects.toThrow();
  });

  it('writes 0o755 to .sh scripts', async () => {
    const service = new HydraOsDiscoveryInitrdService('test-job', makeDeps(), new CommonInitrdUtils('test-job'));
    const root = await fresh('sh-script');
    const scriptsDir = join(root, 'usr', 'local', 'bin');
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(join(scriptsDir, 'setup.sh.njk'), '#!/bin/bash\necho {{ msg }}');

    await asMutable(service).renderAllTemplates(root, { msg: 'hello' });

    const mode = (await stat(join(scriptsDir, 'setup.sh'))).mode & 0o777;
    expect(mode).toBe(0o755);
  });

  it('leaves non-bin config files at 0o644 (no execute bit)', async () => {
    const service = new HydraOsDiscoveryInitrdService('test-job', makeDeps(), new CommonInitrdUtils('test-job'));
    const root = await fresh('etc-config');
    const etcDir = join(root, 'etc');
    await mkdir(etcDir, { recursive: true });
    await writeFile(join(etcDir, 'config.conf.njk'), 'setting={{ value }}');

    await asMutable(service).renderAllTemplates(root, { value: '42' });

    const mode = (await stat(join(etcDir, 'config.conf'))).mode & 0o777;
    expect(mode).not.toBe(0o755);
  });
});

describe('HydraOsDiscoveryInitrdService.buildHydraOsDiscoveryInitrd — output filename', () => {
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'output-name-'));
    process.env.PERSISTENT_STORAGE_PATH = tmpRoot;
    resetInitrdConfigForTests();
  });

  afterAll(async () => {
    delete process.env.PERSISTENT_STORAGE_PATH;
    resetInitrdConfigForTests();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function runBuild(outputName: string | null): Promise<{ executedOutput: string | null }> {
    const utils = new CommonInitrdUtils('test-job');
    let executedOutput: string | null = null;
    utils.executeInitrdBuild = (async (_initrdDir: string, outputFile: string) => {
      executedOutput = outputFile;
      await writeFile(outputFile, Buffer.from('img'));
    }) as typeof utils.executeInitrdBuild;

    const deps = makeDeps();
    const service = new HydraOsDiscoveryInitrdService('t', deps, utils);
    const collectSpy = vi
      .spyOn(
        asMutable(service) as unknown as {
          collectTemplateVariables: (...a: unknown[]) => Promise<Record<string, unknown>>;
        },
        'collectTemplateVariables',
      )
      .mockResolvedValue({});
    const renderSpy = vi
      .spyOn(
        asMutable(service) as unknown as { renderAllTemplates: (...a: unknown[]) => Promise<void> },
        'renderAllTemplates',
      )
      .mockResolvedValue();
    const assetsSpy = vi
      .spyOn(
        service as unknown as { copyDeviceAssetsToInitrd: (...a: unknown[]) => Promise<void> },
        'copyDeviceAssetsToInitrd',
      )
      .mockResolvedValue();

    await service.buildHydraOsDiscoveryInitrd(
      'job-1',
      '0',
      { id: 0, mac: 'aa:bb:cc:dd:ee:ff' },
      outputName,
      '192.0.2.50',
    );
    expect(collectSpy).toHaveBeenCalledWith({ id: 0, mac: 'aa:bb:cc:dd:ee:ff' }, '0', 'job-1', '192.0.2.50', null);

    collectSpy.mockRestore();
    renderSpy.mockRestore();
    assetsSpy.mockRestore();
    return { executedOutput };
  }

  it('writes the image to the requested MAC-keyed build name when output_name is provided', async () => {
    const macName = 'brokkr-discovery-mac-aabbccddeeff.img';
    const { executedOutput } = await runBuild(macName);

    const buildsDir = join(tmpRoot, 'initrd-builds');
    expect(executedOutput).toBe(join(buildsDir, macName));
    await expect(stat(join(buildsDir, macName))).resolves.toBeDefined();
    await expect(stat(join(buildsDir, 'brokkr-discovery-0.img'))).rejects.toThrow();
  });

  it('defaults to the device_id-keyed name when output_name is omitted', async () => {
    const { executedOutput } = await runBuild(null);
    const buildsDir = join(tmpRoot, 'initrd-builds');
    expect(executedOutput).toBe(join(buildsDir, 'brokkr-discovery-0.img'));
    await expect(stat(join(buildsDir, 'brokkr-discovery-0.img'))).resolves.toBeDefined();
  });
});

describe('HydraOsDiscoveryInitrdService.collectTemplateVariables — deployment keys', () => {
  it('adds the deployment keys after the zctrl key', async () => {
    const service = new HydraOsDiscoveryInitrdService('test-job', makeDeps());

    const templateVars = await asMutable(service).collectTemplateVariables(
      { id: 'dev-1' },
      'dev-1',
      'test-job',
      '192.0.2.50',
      'ssh-ed25519 AAAADEPLOY renter@host',
    );

    expect(templateVars.pubkeys).toEqual([
      'ssh-ed25519 BRIDGEADMINKEY admin',
      ...new CommonInitrdUtils('test-job').parseSshKeys('ssh-ed25519 AAAADEPLOY renter@host'),
    ]);
  });

  it('adds no keys without a rescue record', async () => {
    const service = new HydraOsDiscoveryInitrdService('test-job', makeDeps());

    const templateVars = await asMutable(service).collectTemplateVariables({ id: 'dev-1' }, 'dev-1', 'test-job', '');

    expect(templateVars.pubkeys).toEqual(['ssh-ed25519 BRIDGEADMINKEY admin']);
  });
});

describe('HydraOsDiscoveryInitrdService.buildHydraOsDiscoveryInitrd — agent token beside deployment keys', () => {
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'rescue-token-'));
    process.env.PERSISTENT_STORAGE_PATH = tmpRoot;
    resetInitrdConfigForTests();
  });

  afterAll(async () => {
    delete process.env.PERSISTENT_STORAGE_PATH;
    resetInitrdConfigForTests();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function buildImage(
    rescueKeys: string | null,
    agentBootstrap = false,
    deviceId = 'dev-1',
    deviceData: Record<string, unknown> = { id: 'dev-1' },
  ) {
    const utils = new CommonInitrdUtils('test-job');
    const files = new Map<string, string>();
    vi.spyOn(utils, 'executeInitrdBuild').mockImplementation(async (initrdDir: string, outputFile: string) => {
      for (const entry of await readdir(initrdDir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const path = join(entry.parentPath, entry.name);
        files.set(relative(initrdDir, path), await readFile(path, 'utf8'));
      }
      await writeFile(outputFile, Buffer.from('img'));
    });
    const deps = makeDeps({ agentBootstrap });
    const service = new HydraOsDiscoveryInitrdService('test-job', deps, utils);

    await service.buildHydraOsDiscoveryInitrd('test-job', deviceId, deviceData, null, '192.0.2.50', rescueKeys);
    return { deps, files };
  }

  it('mints no token and renders no agent config when the image carries deployment keys', async () => {
    const { deps, files } = await buildImage('ssh-ed25519 AAAADEPLOY renter@host');

    expect(deps.agentTokens.mintOrReuseDevice).not.toHaveBeenCalled();
    expect(deps.agentTokens.mintOrReuseDiscovery).not.toHaveBeenCalled();
    expect([...files.keys()].filter((path) => path.includes('agent.yaml'))).toEqual([]);
    expect([...files.values()].some((content) => content.includes('test-agent-token'))).toBe(false);
    expect(files.get('brokkr/root/.ssh/authorized_keys')).toContain('AAAADEPLOY');
  });

  it('mints no token and renders no agent config on a renter rescue without deployment keys', async () => {
    const { deps, files } = await buildImage('');

    expect(deps.agentTokens.mintOrReuseDevice).not.toHaveBeenCalled();
    expect(deps.agentTokens.mintOrReuseDiscovery).not.toHaveBeenCalled();
    expect([...files.keys()].filter((path) => path.includes('agent.yaml'))).toEqual([]);
    expect([...files.values()].some((content) => content.includes('test-agent-token'))).toBe(false);
  });

  it('mints the device token into the agent config when the image carries no deployment keys', async () => {
    const { deps, files } = await buildImage(null);

    expect(deps.agentTokens.mintOrReuseDevice).toHaveBeenCalledWith('dev-1', 'test-job');
    expect(files.get('brokkr/opt/brokkr/agent.yaml')).toContain('token: "test-agent-token"');
    expect(files.get('brokkr/root/.ssh/authorized_keys')).not.toContain('AAAADEPLOY');
  });

  it('mints no token and points the agent config at the bootstrap file when bootstrap images are on', async () => {
    const { deps, files } = await buildImage(null, true);

    expect(deps.agentTokens.mintOrReuseDevice).not.toHaveBeenCalled();
    expect(deps.agentTokens.mintOrReuseDiscovery).not.toHaveBeenCalled();
    expect(files.get('brokkr/opt/brokkr/agent.yaml')).toContain('bootstrap_token_file: "/opt/brokkr/bootstrap.token"');
    expect(files.get('brokkr/opt/brokkr/agent.yaml')).not.toContain('token: "');
    expect([...files.values()].some((content) => content.includes('test-agent-token'))).toBe(false);
    expect([...files.keys()].some((path) => path.endsWith('bootstrap.token'))).toBe(false);
  });

  it('mints no discovery token into a MAC-keyed image when bootstrap images are on', async () => {
    const { deps, files } = await buildImage(null, true, NIL_DEVICE_ID, {
      id: NIL_DEVICE_ID,
      mac: 'aa:bb:cc:dd:ee:ff',
    });

    expect(deps.agentTokens.mintOrReuseDiscovery).not.toHaveBeenCalled();
    expect(files.get('brokkr/opt/brokkr/agent.yaml')).toContain('bootstrap_token_file:');
    expect([...files.values()].some((content) => content.includes('test-agent-token'))).toBe(false);
  });

  it('renders no agent config into a rescue image when bootstrap images are on', async () => {
    const { files } = await buildImage('ssh-ed25519 AAAADEPLOY renter@host', true);

    expect([...files.keys()].filter((path) => path.includes('agent.yaml'))).toEqual([]);
  });
});

describe('HydraOsDiscoveryInitrdService.buildHydraOsDiscoveryInitrd — agent log level', () => {
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'agent-log-level-'));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    resetInitrdConfigForTests();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  function setUp(logLevel: string) {
    vi.stubEnv('PERSISTENT_STORAGE_PATH', tmpRoot);
    vi.stubEnv('LOG_LEVEL', logLevel);
    resetInitrdConfigForTests();
    const utils = new CommonInitrdUtils('test-job');
    const files = new Map<string, string>();
    const execute = vi
      .spyOn(utils, 'executeInitrdBuild')
      .mockImplementation(async (initrdDir: string, outputFile: string) => {
        for (const entry of await readdir(initrdDir, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const path = join(entry.parentPath, entry.name);
          files.set(relative(initrdDir, path), await readFile(path, 'utf8'));
        }
        await writeFile(outputFile, Buffer.from('img'));
      });
    const service = new HydraOsDiscoveryInitrdService('test-job', makeDeps(), utils);
    const build = (rescueKeys: string | null = null) =>
      service.buildHydraOsDiscoveryInitrd('test-job', 'dev-1', { id: 'dev-1' }, null, '192.0.2.50', rescueKeys);
    return { build, execute, files };
  }

  it('renders LOG_LEVEL=warning as the agent level warn', async () => {
    const { build, files } = setUp('warning');

    await build();
    expect(files.get('brokkr/opt/brokkr/agent.yaml')).toContain('  log_level: warn\n');
  });

  it.each(['verbose', ''])('fails the build with an InitrdBuildError for LOG_LEVEL=%j', async (logLevel) => {
    const { build, execute } = setUp(logLevel);

    const error = await build().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(InitrdBuildError);
    expect(error).toHaveProperty(
      'message',
      expect.stringMatching(
        /^Could not build brokkr-discovery initrd for device dev-1: LOG_LEVEL ".*" has no agent equivalent/,
      ),
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it('builds an image without an agent config for an unknown LOG_LEVEL', async () => {
    const { build, files } = setUp('verbose');

    await build('ssh-ed25519 AAAADEPLOY renter@host');
    expect([...files.keys()].filter((path) => path.includes('agent.yaml'))).toEqual([]);
  });
});

describe('HydraOsDiscoveryInitrdService.buildHydraOsDiscoveryInitrd — zone controllers in agent.yaml', () => {
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'agent-zctrls-'));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    resetInitrdConfigForTests();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  function setUp(getAllZctrlHostnames: Mock<(...args: any[]) => any>, agentBootstrap = false) {
    vi.stubEnv('PERSISTENT_STORAGE_PATH', tmpRoot);
    resetInitrdConfigForTests();
    const utils = new CommonInitrdUtils('test-job');
    const files = new Map<string, string>();
    const execute = vi
      .spyOn(utils, 'executeInitrdBuild')
      .mockImplementation(async (initrdDir: string, outputFile: string) => {
        for (const entry of await readdir(initrdDir, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const path = join(entry.parentPath, entry.name);
          files.set(relative(initrdDir, path), await readFile(path, 'utf8'));
        }
        await writeFile(outputFile, Buffer.from('img'));
      });
    const service = new HydraOsDiscoveryInitrdService(
      'test-job',
      makeDeps({ getAllZctrlHostnames, agentBootstrap }),
      utils,
    );
    const build = (rescueKeys: string | null = null) =>
      service.buildHydraOsDiscoveryInitrd('test-job', 'dev-1', { id: 'dev-1' }, null, '192.0.2.50', rescueKeys);
    return { build, execute, files };
  }

  it.each([false, true])('builds an agent.yaml the agent schema accepts (bootstrap images %s)', async (bootstrap) => {
    const { build, files } = setUp(
      vi.fn(async () => ['zctrl-zone-0', 'zctrl-zone-1']),
      bootstrap,
    );

    await build();
    const config = AgentConfig.parse(load(files.get('brokkr/opt/brokkr/agent.yaml') ?? ''));

    expect(config.bridges.map((b) => b.address)).toEqual(['zctrl-zone-0:443', 'zctrl-zone-1:443']);
  });

  it.each([
    ['empty', vi.fn(async () => [])],
    [
      'unreadable',
      vi.fn(async () => {
        throw new Error('registry down');
      }),
    ],
  ])('fails the build before packing the image when the registry is %s', async (_case, getAllZctrlHostnames) => {
    const { build, execute } = setUp(getAllZctrlHostnames);

    const error = await build().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(InitrdBuildError);
    expect(error).toHaveProperty(
      'message',
      'Could not build brokkr-discovery initrd for device dev-1: no zone controller for agent.yaml: the zone controller registry is empty or unreadable',
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it('fails the token-less bootstrap image build when the registry is empty', async () => {
    const { build, execute } = setUp(
      vi.fn(async () => []),
      true,
    );

    await expect(build()).rejects.toBeInstanceOf(InitrdBuildError);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ['deployment-key', 'ssh-ed25519 AAAADEPLOY renter@host'],
    ['rescue', ''],
  ])('still builds a %s image, which carries no agent.yaml, when the registry is empty', async (_case, rescueKeys) => {
    const { build, execute, files } = setUp(vi.fn(async () => []));

    await build(rescueKeys);

    expect(execute).toHaveBeenCalledOnce();
    expect([...files.keys()].filter((path) => path.includes('agent.yaml'))).toEqual([]);
  });
});
