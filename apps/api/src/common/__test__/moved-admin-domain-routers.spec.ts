// Proves that nomad/hub.hcl builds one router on the admin host for each moved admin domain, on the boss service only,
// and that the map keys are the domains of the manifest path aliases below the admin root. Reads the job spec as text.
import pluginsConfig from '@hydrahost/plugins-config';
import { PATH_ALIAS_SOURCE_ROOT } from 'src/plugin-host/path-alias-table';
import { describe, expect, it } from 'vitest';
import { hasTemplate, readTemplateIfPresent } from './env-template-test-helpers';

const SEGMENT = '[a-z0-9][a-z0-9-]*';
const PATH = `"/api/v1/admin/${SEGMENT}(/${SEGMENT})*"`;
const MAP_ENTRY = new RegExp(`^ {4}[a-z][a-z0-9-]* += \\[${PATH}(, ${PATH})*\\]$`);
const PATH_MATCHER = /^ {4}domain => join\(" \|\| ", \[for path in paths : "([^"]+)"\]\)$/m;
const MATCHER = /^(Path|PathPrefix)\(`([^`]*)`\)$/;

function movedDomainEntries(spec: string): string[] {
  const lines = spec.split('\n');
  const start = lines.findIndex((line) => line.startsWith('  moved_admin_domains = {'));
  if (lines[start] === '  moved_admin_domains = {}') return [];
  const end = lines.findIndex((line, index) => index > start && line === '  }');
  return lines.slice(start + 1, end);
}

function movedDomainPaths(spec: string): Map<string, string[]> {
  const paths = new Map<string, string[]>();
  for (const entry of movedDomainEntries(spec)) {
    const [domain = ''] = entry.trim().split(/\s/, 1);
    paths.set(
      domain,
      [...entry.matchAll(/"([^"]+)"/g)].map(([, path = '']) => path),
    );
  }
  return paths;
}

function matcherOf(spec: string, paths: string[]): string {
  const template = PATH_MATCHER.exec(spec)?.[1] ?? '';
  return paths.map((path) => template.replaceAll('${path}', path)).join(' || ');
}

function matcherTakes(matcher: string, requestPath: string): boolean {
  return matcher.split(' || ').some((part) => {
    const match = MATCHER.exec(part);
    if (!match) throw new Error(`The matcher part ${part} is not one Path or PathPrefix`);
    return match[1] === 'Path' ? requestPath === match[2] : requestPath.startsWith(match[2]);
  });
}

describe.skipIf(!hasTemplate('hub.hcl'))('routers of the moved admin domains', () => {
  const spec = readTemplateIfPresent('hub.hcl');

  it('builds one router on the admin host for each moved domain', () => {
    expect(spec).toContain(
      '"traefik.http.routers.hydraos-admin-moved-${domain}.rule=Host(`${local.admin_hostname}`) && (${matcher})",',
    );
    expect(spec).toContain(
      '"traefik.http.routers.hydraos-admin-moved-${domain}.priority=${local.router_priority + 10}",',
    );
    expect(spec).toContain('"traefik.http.routers.hydraos-admin-moved-${domain}.entrypoints=websecure",');
    expect(spec).toContain('"traefik.http.routers.hydraos-admin-moved-${domain}.tls=true",');
  });

  it('adds the routers to the boss service only', () => {
    expect(spec).toContain('], service.key == "boss" ? local.moved_admin_router_tags : [])');
    expect(spec).toContain('tags = concat([');
    expect(spec.split('local.moved_admin_router_tags')).toHaveLength(2);
  });

  it('puts no middleware on a moved-domain router', () => {
    const start = spec.indexOf('moved_admin_router_tags = flatten([');
    const template = spec.slice(start, spec.indexOf('\n  ])', start));

    expect(start).toBeGreaterThanOrEqual(0);
    expect(template).toContain('hydraos-admin-moved-');
    expect(template).not.toContain('middlewares');
    expect(template).not.toContain('replacepath');
  });

  it('takes only lists of literal paths below /api/v1/admin/', () => {
    expect(spec.split('moved_admin_domains = ')).toHaveLength(2);
    for (const entry of movedDomainEntries(spec)) expect(entry).toMatch(MAP_ENTRY);
  });

  it('builds the matcher of a domain from its paths, and the routers from the built matchers', () => {
    expect(spec).toContain('    for domain, paths in local.moved_admin_domains :\n    domain => join(');
    expect(spec).toContain('    for domain, matcher in local.moved_admin_matchers : [');
    expect(matcherOf(spec, ['/api/v1/admin/zones', '/api/v1/admin/zone-secrets'])).toBe(
      'Path(`/api/v1/admin/zones`) || PathPrefix(`/api/v1/admin/zones/`) || ' +
        'Path(`/api/v1/admin/zone-secrets`) || PathPrefix(`/api/v1/admin/zone-secrets/`)',
    );
  });

  it.each([
    ['/api/v1/admin/servers', true],
    ['/api/v1/admin/servers/', true],
    ['/api/v1/admin/servers/1', true],
    ['/api/v1/admin/servers/1/jobs', true],
    ['/api/v1/admin/servers-archive', false],
    ['/api/v1/admin/servers-archive/1', false],
    ['/api/v1/admin/serversx', false],
    ['/api/v1/admin/server', false],
    ['/api/v1/admin', false],
    ['/x/api/v1/admin/servers', false],
  ])('sends the request path %s to the hub for the entry /api/v1/admin/servers: %s', (requestPath, taken) => {
    expect(matcherTakes(matcherOf(spec, ['/api/v1/admin/servers']), requestPath)).toBe(taken);
  });

  it('has one map entry for each domain of a manifest path alias below the admin root, and no other entry', () => {
    const declared = new Set(
      pluginsConfig.flatMap(({ plugin }) =>
        (plugin.pathAliases ?? [])
          .filter(({ from }) => from.startsWith(PATH_ALIAS_SOURCE_ROOT))
          .map(({ domain }) => domain),
      ),
    );
    const mapped = movedDomainEntries(spec).map((entry) => entry.trim().split(/\s/, 1)[0]);

    expect(mapped.sort()).toEqual([...declared].sort());
  });

  it('sends each manifest path alias below the admin root to the hub, and lists no path that takes no alias', () => {
    const aliases = pluginsConfig.flatMap(({ plugin }) =>
      (plugin.pathAliases ?? []).filter(({ from }) => from.startsWith(PATH_ALIAS_SOURCE_ROOT)),
    );
    const paths = movedDomainPaths(spec);

    for (const { domain, from } of aliases) {
      expect(matcherTakes(matcherOf(spec, paths.get(domain) ?? []), from), from).toBe(true);
    }
    for (const [domain, listed] of paths) {
      for (const path of listed) {
        const taken = aliases.filter(
          (alias) => alias.domain === domain && matcherTakes(matcherOf(spec, [path]), alias.from),
        );
        expect(taken.length, path).toBeGreaterThan(0);
      }
    }
  });

  it.each([
    '    servers      = ["/api/v1/admin/servers"]',
    '    zone-secrets = ["/api/v1/admin/zones", "/api/v1/admin/zone-secrets"]',
  ])('accepts the line that nomad fmt writes in a map of two domains: %s', (entry) => {
    expect(MAP_ENTRY.test(entry)).toBe(true);
  });

  it.each([
    ['    servers = ["/api/v1/admin/servers"]', true],
    ['    servers = ["/api/v1/admin/servers/jobs", "/api/v1/admin/server-notes"]', true],
    ['    servers = ["/api/v1/admin/servers/"]', false],
    ['    servers = ["/api/v1/admin/servers//jobs"]', false],
    ['    servers = ["/api/v1/admin/servers/../zones"]', false],
    ['    servers = ["/api/v1/admin/servers/./jobs"]', false],
    ['    servers = ["/api/v1/admin/"]', false],
    ['    servers = ["/api/v1/admin"]', false],
    ['    servers = ["/x/api/v1/admin/servers"]', false],
    ['    servers = ["/api/v1/servers"]', false],
    ['    servers = ["/api/v1/admin/Servers"]', false],
    ['    servers = ["/api/v1/admin/servers", "/"]', false],
    ['    servers = ["/api/v1/admin/servers`) || PathPrefix(`/"]', false],
    ['    servers = ["/api/v1/admin/servers/{id}"]', false],
    ['    servers = ["/api/v1/admin/servers/${local.hostname}"]', false],
    ['    servers = []', false],
    ['    servers = "/api/v1/admin/servers"', false],
    ['    servers = "PathPrefix(`/api/v1/admin/servers`)"', false],
    ['    servers = ["PathPrefix(`/api/v1/admin/servers`)"]', false],
    ['    servers = ["PathRegexp(`.*|/api/v1/admin/`)"]', false],
    ['    Servers = ["/api/v1/admin/servers"]', false],
    ['    # servers', false],
  ])('reads the map entry %s as valid: %s', (entry, valid) => {
    expect(MAP_ENTRY.test(entry)).toBe(valid);
  });
});
