// proves which objects contractTextStrip edits in a production build and which modules it leaves byte-identical.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { build, parseAst } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { contractTextStrip, stripContractText } from '../contract-text-strip.js';

function run(code: string, id: string) {
  return stripContractText(code, id, (source) => parseAst(source));
}

function strip(code: string, id = '/repo/packages/api-client/dist/esm/contract/zones.js'): string {
  const result = run(code, id);
  if (result === null) throw new Error('the module was not changed');
  return result.code;
}

describe('contractTextStrip', () => {
  it('only applies to a build', () => {
    expect(contractTextStrip().apply).toBe('build');
  });

  it('removes the summary, description and metadata of a route and keeps every other key', () => {
    const code = `export const route = {
  method: 'GET',
  path: '/api/v1/zones/:id',
  pathParams: { id: 1 },
  query: { page: 2 },
  body: { name: 3 },
  headers: { h: 4 },
  responses: { 200: 5, 404: 6 },
  summary: 'Get a zone',
  description: 'Requires the zone:read permission.',
  metadata: { visibility: 'internal' },
};
`;
    const out = strip(code);

    expect(out).not.toMatch(/summary|description|metadata|visibility|permission/);
    expect(out).toContain("method: 'GET'");
    expect(out).toContain("path: '/api/v1/zones/:id'");
    for (const kept of ['pathParams', 'query', 'body', 'headers', 'responses']) expect(out).toContain(kept);
    expect(() => parseAst(out)).not.toThrow();
  });

  it('removes the prose when it comes between other keys, and with string literal keys', () => {
    const out = strip(`export const route = {
  summary: 'A',
  'path': '/x',
  "description": 'B',
  responses: { 200: 1 },
  'metadata': { visibility: 'public' },
  body: 2,
};
`);

    expect(out).not.toMatch(/summary|description|metadata|visibility/);
    expect(out).toContain("'path': '/x'");
    expect(out).toContain('body: 2');
    expect(() => parseAst(out)).not.toThrow();
  });

  it('removes the prose of a route written on one line without a trailing comma', () => {
    const out = strip("export const r = { path: '/a', responses: {}, summary: 'S', description: 'D', metadata: { a: 1 } };");

    expect(out).toBe("export const r = { path: '/a', responses: {} };");
  });

  it('removes the description of a route that is built from a spread', () => {
    const out = strip(`export const wrap = (route) => ({
  ...route,
  path: '/api/v1/commissioning/x',
  responses: { 200: 1 },
  description: \`\${route.description ?? ''} Cross-tenant: the operator may ...\`,
});
`);

    expect(out).not.toContain('Cross-tenant');
    expect(out).toContain('...route');
    expect(out).toContain('responses');
    expect(() => parseAst(out)).not.toThrow();
  });

  it('removes the prose of a wrapper that rewrites the path of a spread route', () => {
    const out = strip(`export const wrap = (route) => ({
  ...route,
  path: \`/plugins/x\${route.path}\`,
  summary: \`\${route.summary ?? ''} (operator-only)\`,
  description: \`\${route.description ?? ''} Operator-only.\`,
  metadata: { visibility: 'internal' },
});
`);

    expect(out).not.toMatch(/summary|description|metadata|visibility|Operator-only/);
    expect(out).toContain('...route');
    expect(() => parseAst(out)).not.toThrow();
  });

  it('removes the prose of routes nested in a router object', () => {
    const out = strip(`export const router = {
  list: { method: 'GET', path: '/a', responses: {}, summary: 'List', description: 'L' },
  nested: { get: { method: 'GET', path: '/b', responses: {}, summary: 'Get', metadata: { v: 1 } } },
  title: 'kept',
};
`);

    expect(out).not.toMatch(/summary|description|metadata/);
    expect(out).toContain("title: 'kept'");
    expect(out).toContain("path: '/b'");
  });

  it('returns a source map for a changed module', () => {
    const code = "export const r = {\n  path: '/a',\n  responses: {},\n  summary: 'S',\n};\n";
    const result = run(code, '/x/contract.ts');

    expect(result?.map.sources).toEqual(['/x/contract.ts']);
    expect(result?.map.mappings.split(';')).toHaveLength(result?.code.split('\n').length ?? 0);
  });

  it('leaves a plugin front end manifest route alone', () => {
    const code =
      "export const responses = 0;\nexport const routes = [{ path: '/hubspot', label: 'HubSpot', description: 'Lead sync status' }];\n";

    expect(run(code, '/repo/packages/plugins/hubspot-leads/dist/esm/frontend/index.js')).toBeNull();
  });

  it('leaves an object with a description and no responses alone', () => {
    const code =
      "export const metadata = 0;\nexport const option = { path: '/a', description: 'shown in the picker', summary: 'x' };\n";

    expect(run(code, '/repo/apps/web/src/lib/option.ts')).toBeNull();
  });

  it('leaves an object with a path and a summary but no responses and no metadata alone', () => {
    const code = "export const responses = 0;\nexport const option = { path: '/a', summary: 'x' };\n";

    expect(run(code, '/repo/apps/web/src/lib/option.ts')).toBeNull();
  });

  it('leaves an object with a path and metadata but no summary and no responses alone', () => {
    const code = "export const t = { path: '/a', description: 'D', metadata: 1 };\n";

    expect(run(code, '/repo/apps/web/src/lib/t.ts')).toBeNull();
  });

  it('leaves an object that has responses but no path alone', () => {
    const code = "export const path = 1;\nexport const x = { responses: {}, description: 'D' };\n";

    expect(run(code, '/repo/apps/web/src/lib/x.ts')).toBeNull();
  });

  it('leaves a module without a route alone', () => {
    expect(run("export const a = 'description';\n", '/repo/apps/web/src/lib/a.ts')).toBeNull();
    expect(run("export const path = 1; export const responses = 2; export const summary = 3;\n", '/x/b.ts')).toBeNull();
  });

  it('leaves a module that is not a script alone', () => {
    expect(run('{"path":"/a","responses":{},"description":"D"}', '/repo/data.json')).toBeNull();
  });

  it('leaves a module under node_modules alone', () => {
    const code = "export const r = { path: '/a', responses: {}, metadata: { a: 1 } };\n";

    expect(run(code, '/repo/node_modules/@ts-rest/core/index.esm.mjs')).toBeNull();
    expect(run(code, 'C:\\repo\\node_modules\\dep\\index.js')).toBeNull();
    expect(run(code, '/repo/node_modules/.pnpm/dep@1/node_modules/dep/index.js?v=1')).toBeNull();
    expect(run(code, '/repo/packages/api-client/dist/esm/contract/zones.js')).not.toBeNull();
  });

  it('ignores a computed key', () => {
    const code = "const k = 'description'; export const r = { path: '/a', responses: {}, [k]: 'D' };\n";

    expect(run(code, '/x/c.js')).toBeNull();
  });
});

describe('contractTextStrip in a Vite build', () => {
  let root: string;

  function write(relativePath: string, content: string): string {
    const path = join(root, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'contract-text-strip-'));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps the route prose out of the bundle and the route paths in', async () => {
    write(
      'dep/contract.ts',
      `export const contract = {
  getZone: {
    method: 'GET',
    path: '/api/v1/zones/:id',
    responses: { 200: 'ok' },
    summary: 'Fetch one zone',
    description: 'Visible only to holders of the secret reveal permission.',
    metadata: { visibility: 'internal' },
  },
};
export const manifest = [{ path: '/plugins/x', label: 'X', description: 'Kept manifest text' }];
`,
    );
    const entry = write('main.ts', "import { contract, manifest } from './dep/contract';\nconsole.log(contract, manifest);\n");

    const output = await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [contractTextStrip()],
      build: { write: false, minify: false, rolldownOptions: { input: entry } },
    });
    const bundles = Array.isArray(output) ? output : [output];
    const code = bundles
      .flatMap((bundle) => ('output' in bundle ? bundle.output : []))
      .map((chunk) => ('code' in chunk ? chunk.code : ''))
      .join('\n');

    expect(code).toContain('/api/v1/zones/:id');
    expect(code).toContain('Kept manifest text');
    expect(code).not.toMatch(/Fetch one zone|secret reveal|visibility/);
  });
});
