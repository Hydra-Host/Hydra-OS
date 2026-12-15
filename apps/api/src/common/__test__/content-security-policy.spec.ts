// proves the hub CSP gives a plugin document its own sources only, gives every other path the app policy, and skips the API docs off the staff hostname.
// each case boots a bare Nest app on loopback with the CSP middleware alone, so every path answers 404 with the header set.
import { definePlugin, PLUGIN_CSP_DIRECTIVES, type PluginCspContribution } from '@hydrahost/plugin-sdk';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { applyContentSecurityPolicy, type ContentSecurityPolicyOptions } from '../content-security-policy';
import { API_DOCS_PATHS } from '../docs-paths';
import { collectPluginDocuments } from '../plugin-documents';
import type { StaffHost } from '../staff-host';

const BASE_POLICY =
  "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; " +
  "base-uri 'self'; form-action 'self'; upgrade-insecure-requests";

const TERMINAL_CSP: PluginCspContribution = {
  scriptSrc: ['https://runtime.terminal.example', "'wasm-unsafe-eval'"],
  workerSrc: ['blob:'],
  connectSrc: ['data:', 'wss://disks.terminal.example'],
};

const trackerManifest = definePlugin({
  id: 'csp-tracker',
  version: '0.0.0',
  csp: {
    scriptSrc: ['https://tracker.example'],
    connectSrc: ['https://api.tracker.example'],
    frameSrc: ['https://embed.tracker.example'],
  },
});

const terminalManifest = definePlugin({
  id: 'csp-terminal',
  version: '0.0.0',
  documents: [{ paths: ['/csp-terminal', '/csp-terminal/'], file: '/csp-terminal.html', csp: TERMINAL_CSP }],
});

const opsManifest = definePlugin({
  id: 'csp-ops',
  version: '0.0.0',
  staffCsp: { connectSrc: ['https://ops.example'] },
});

const STAFF = 'staff.example.com';
const CUSTOMER = 'app.example.com';
const staffHost: StaffHost = {
  origin: 'https://staff.example.com',
  host: STAFF,
  protocol: 'https',
  customerBaseUrl: 'https://app.example.com',
};
const OPS_GRANTS: ContentSecurityPolicyOptions['staffCapabilities'] = new Map([
  [opsManifest.id, { staffCsp: opsManifest.staffCsp ?? {} }],
]);

const APP_PATHS = ['/', '/servers', '/api/v1/me'];
const TERMINAL_PATHS = ['/csp-terminal', '/csp-terminal/', '/csp-terminal.html'];
const DOCS_PATHS = [
  ...Object.values(API_DOCS_PATHS),
  `${API_DOCS_PATHS.swaggerV1}-json`,
  `${API_DOCS_PATHS.swagger}-json`,
];

function grantsOf(csp: PluginCspContribution | undefined): Array<[string, string]> {
  return PLUGIN_CSP_DIRECTIVES.flatMap((directive) =>
    (csp?.[directive] ?? []).map((source): [string, string] => [
      directive.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`),
      source,
    ]),
  );
}

const TERMINAL_GRANTS = grantsOf(TERMINAL_CSP);
const TRACKER_GRANTS = grantsOf(trackerManifest.csp);

function sourcesOf(policy: string, directive: string): string[] {
  const match = policy.split('; ').find((part) => part.split(' ')[0] === directive);
  return match ? match.split(' ').slice(1) : [];
}

const FULL_GRANTS: ReadonlyMap<string, { csp: PluginCspContribution }> = new Map([
  [trackerManifest.id, { csp: trackerManifest.csp ?? {} }],
  [terminalManifest.id, { csp: TERMINAL_CSP }],
]);

function pluginsWith(
  terminalEnabled: boolean,
  capabilities: ReadonlyMap<string, { csp: PluginCspContribution }> = FULL_GRANTS,
): ContentSecurityPolicyOptions {
  const entries = [
    { plugin: trackerManifest, enabled: true },
    { plugin: terminalManifest, enabled: terminalEnabled },
    { plugin: opsManifest, enabled: true },
  ];
  return {
    entries,
    capabilities,
    documents: collectPluginDocuments(entries, { capabilities }),
    upgradeInsecureRequests: true,
    staffCapabilities: new Map(),
    staffHost: null,
  };
}

function onStaffHostname(
  options: ContentSecurityPolicyOptions,
  staffCapabilities: ContentSecurityPolicyOptions['staffCapabilities'] = OPS_GRANTS,
): ContentSecurityPolicyOptions {
  return { ...options, staffCapabilities, staffHost };
}

async function policyFor(
  path: string,
  options: ContentSecurityPolicyOptions,
  headers: Record<string, string> = {},
): Promise<string | undefined> {
  const moduleRef = await Test.createTestingModule({}).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
  app.set('trust proxy', true);
  applyContentSecurityPolicy(app, options);
  await app.listen(0, '127.0.0.1');
  try {
    const response = await request(app.getHttpServer()).get(path).set(headers);
    return response.headers['content-security-policy'];
  } finally {
    await app.close();
  }
}

describe('applyContentSecurityPolicy', () => {
  it('reads a non-empty grant list from the terminal document csp', () => {
    expect(TERMINAL_GRANTS.length).toBeGreaterThan(0);
  });

  it('pins the public API docs URLs', () => {
    expect(API_DOCS_PATHS).toEqual({
      swaggerV1: '/api/v1/swagger',
      swagger: '/api/swagger',
      redocV1: '/api/v1/redoc',
      redoc: '/api/redoc',
    });
  });

  it('sends the base policy when no plugin adds a source', async () => {
    expect(
      await policyFor('/', {
        entries: [],
        capabilities: new Map(),
        documents: [],
        upgradeInsecureRequests: true,
        staffCapabilities: new Map(),
        staffHost: null,
      }),
    ).toBe(BASE_POLICY);
  });

  it('drops upgrade-insecure-requests from the base policy for a plain-http origin', async () => {
    expect(
      await policyFor('/', {
        entries: [],
        capabilities: new Map(),
        documents: [],
        upgradeInsecureRequests: false,
        staffCapabilities: new Map(),
        staffHost: null,
      }),
    ).toBe(BASE_POLICY.replace('; upgrade-insecure-requests', ''));
  });

  it('adds only granted sources to the app policy', async () => {
    const granted = new Map([[trackerManifest.id, { csp: { scriptSrc: ['https://tracker.example'] } }]]);
    const policy = await policyFor('/', pluginsWith(false, granted));
    expect(sourcesOf(policy, 'script-src')).toEqual(["'self'", 'https://tracker.example']);
    expect(sourcesOf(policy, 'connect-src')).toEqual(["'self'"]);
    expect(sourcesOf(policy, 'frame-src')).toEqual([]);
  });

  it('builds a document policy from the granted subset of its sources', async () => {
    const granted = new Map([[terminalManifest.id, { csp: { scriptSrc: ['https://runtime.terminal.example'] } }]]);
    const policy = await policyFor('/csp-terminal', pluginsWith(true, granted));
    expect(sourcesOf(policy, 'script-src')).toEqual(["'self'", 'https://runtime.terminal.example']);
    expect(sourcesOf(policy, 'worker-src')).toEqual(["'self'"]);
    expect(sourcesOf(policy, 'connect-src')).toEqual(["'self'"]);
  });

  it('ignores entry.plugin.csp when the capabilities map has no entry', async () => {
    expect(await policyFor('/', pluginsWith(false, new Map()))).toBe(BASE_POLICY);
  });

  it.each([...APP_PATHS, ...TERMINAL_PATHS])(
    'drops upgrade-insecure-requests on %s for a plain-http origin',
    async (path) => {
      const policy = await policyFor(path, { ...pluginsWith(true), upgradeInsecureRequests: false });
      expect(policy.split('; ')).not.toContain('upgrade-insecure-requests');
    },
  );

  it.each(APP_PATHS)('keeps the terminal grants off %s and the other plugins on it', async (path) => {
    const policy = await policyFor(path, pluginsWith(true));
    for (const [directive, source] of TERMINAL_GRANTS) {
      expect(sourcesOf(policy, directive)).not.toContain(source);
    }
    for (const [directive, source] of TRACKER_GRANTS) {
      expect(sourcesOf(policy, directive)).toContain(source);
    }
  });

  it.each(TERMINAL_PATHS)('gives %s the terminal grants and no other plugin', async (path) => {
    const policy = await policyFor(path, pluginsWith(true));
    for (const [directive, source] of TERMINAL_GRANTS) {
      expect(sourcesOf(policy, directive)).toContain(source);
    }
    for (const [directive, source] of TRACKER_GRANTS) {
      expect(sourcesOf(policy, directive)).not.toContain(source);
    }
  });

  it.each([...APP_PATHS, ...TERMINAL_PATHS])('sends the app policy on %s when the plugin is disabled', async (path) => {
    const policy = await policyFor(path, pluginsWith(false));
    for (const [directive, source] of TERMINAL_GRANTS) {
      expect(sourcesOf(policy, directive)).not.toContain(source);
    }
    for (const [directive, source] of TRACKER_GRANTS) {
      expect(sourcesOf(policy, directive)).toContain(source);
    }
  });

  it.each(DOCS_PATHS)('sends no CSP on %s', async (path) => {
    expect(await policyFor(path, pluginsWith(true))).toBeUndefined();
  });
});

describe('applyContentSecurityPolicy on a staff hostname', () => {
  it('sends the present policies on each hostname when the hub has no staff hostname', async () => {
    const policy = await policyFor('/', { ...pluginsWith(true), staffCapabilities: OPS_GRANTS }, { Host: STAFF });

    for (const [directive, source] of TRACKER_GRANTS) {
      expect(sourcesOf(policy, directive)).toContain(source);
    }
    expect(policy).not.toContain('https://ops.example');
  });

  it.each(['/', '/api/v1/me'])('drops each csp source on the staff hostname for %s', async (path) => {
    const options = onStaffHostname(pluginsWith(true), new Map());

    expect(await policyFor(path, options, { Host: STAFF })).toBe(BASE_POLICY);
    expect(await policyFor(path, options, { Host: CUSTOMER })).toContain('https://tracker.example');
  });

  it('adds a granted staff source on the staff hostname only', async () => {
    const options = onStaffHostname(pluginsWith(true));
    const onStaff = await policyFor('/', options, { Host: STAFF });
    const onCustomer = await policyFor('/', options, { Host: CUSTOMER });

    expect(sourcesOf(onStaff, 'connect-src')).toEqual(["'self'", 'https://ops.example']);
    expect(sourcesOf(onStaff, 'script-src')).toEqual(["'self'"]);
    expect(onCustomer).not.toContain('https://ops.example');
  });

  it.each(TERMINAL_PATHS)('gives the plugin document path %s the staff policy on the staff hostname', async (path) => {
    const options = onStaffHostname(pluginsWith(true));
    const policy = await policyFor(path, options, { Host: STAFF });

    expect(policy).toBe(await policyFor('/', options, { Host: STAFF }));
    for (const [directive, source] of TERMINAL_GRANTS) {
      expect(sourcesOf(policy, directive)).not.toContain(source);
    }
  });

  it('leaves out a staff source with no grant', async () => {
    const options = onStaffHostname(pluginsWith(true), new Map());

    expect(await policyFor('/', options, { Host: STAFF })).toBe(BASE_POLICY);
  });

  it('leaves out the staff source of a disabled plugin', async () => {
    const enabled = onStaffHostname(pluginsWith(true));
    const entries = enabled.entries.map((entry) => (entry.plugin.id === opsManifest.id ? { ...entry, enabled: false } : entry));

    expect(await policyFor('/', { ...enabled, entries }, { Host: STAFF })).toBe(BASE_POLICY);
  });

  it.each(DOCS_PATHS)('gives the API docs path %s the staff policy on the staff hostname', async (path) => {
    const options = onStaffHostname(pluginsWith(true));
    const policy = await policyFor(path, options, { Host: STAFF });

    expect(policy).toBe(await policyFor('/', options, { Host: STAFF }));
    expect(sourcesOf(policy, 'script-src')).toEqual(["'self'"]);
    expect(sourcesOf(policy, 'connect-src')).toEqual(["'self'", 'https://ops.example']);
  });

  it.each(DOCS_PATHS)('sends no policy for the API docs path %s on the customer hostname', async (path) => {
    expect(await policyFor(path, onStaffHostname(pluginsWith(true)), { Host: CUSTOMER })).toBeUndefined();
  });

  it('does not select the staff policy for a forged X-Forwarded-Host', async () => {
    const options = onStaffHostname(pluginsWith(true));
    const policy = await policyFor('/', options, { Host: CUSTOMER, 'X-Forwarded-Host': STAFF });

    for (const [directive, source] of TRACKER_GRANTS) {
      expect(sourcesOf(policy, directive)).toContain(source);
    }
    expect(policy).not.toContain('https://ops.example');
  });

  it('keeps the staff policy when X-Forwarded-Host names the customer hostname', async () => {
    const options = onStaffHostname(pluginsWith(true));
    const policy = await policyFor('/', options, { Host: STAFF, 'X-Forwarded-Host': CUSTOMER });

    expect(policy).not.toContain('https://tracker.example');
    expect(sourcesOf(policy, 'connect-src')).toEqual(["'self'", 'https://ops.example']);
  });
});
