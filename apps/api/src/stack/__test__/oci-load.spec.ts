import { mkdtempSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { checkEgressUrl, type EgressPolicy } from '../../common/egress/egress-policy';
import {
  createGuardedFetch,
  GUARDED_FETCH_LIMITS,
  GuardedFetchError,
  rawUrlOf,
  type GuardedFetch,
  type GuardedFetchLimits,
  type GuardedFetchRequestRules,
} from '../../common/egress/guarded-fetch';
import { refusalOf } from '../../common/egress/__test__/guarded-fetch-test-kit';
import { assertRegistryPolicyConfigured, LocalImageRefRefusedError, loadStackFromImage } from '../oci-load';

function tarWith(name: string, content: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(content.length.toString(8).padStart(11, '0'), 124);
  header.write('0', 156);
  const body = Buffer.alloc(Math.ceil(content.length / 512) * 512);
  body.write(content);
  return Buffer.concat([header, body, Buffer.alloc(1024)]);
}

describe('loadStackFromImage local refs', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['file:///etc/passwd', 'dir:///etc'])(
    'refuses %s by default so an API caller cannot read the hub filesystem',
    async (ref) => {
      vi.stubEnv('STACK_LOCAL_IMAGE_REFS', '');
      await expect(loadStackFromImage(ref)).rejects.toBeInstanceOf(LocalImageRefRefusedError);
    },
  );

  it('reads a dir:// stack only when local refs are explicitly enabled for development', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-image-'));
    writeFileSync(join(dir, 'stack.yaml'), 'kind: Stack\nmetadata:\n  name: demo\n');
    vi.stubEnv('STACK_LOCAL_IMAGE_REFS', 'true');

    const doc = await loadStackFromImage(`dir://${dir}`);

    expect(doc.metadata).toEqual({ name: 'demo', image: `dir://${dir}` });
  });

  it('reads stack.yaml out of a file:// tarball only when local refs are explicitly enabled', async () => {
    const tarball = join(mkdtempSync(join(tmpdir(), 'stack-tar-')), 'image.tar');
    writeFileSync(tarball, tarWith('stack.yaml', 'kind: Stack\nmetadata:\n  name: packed\n'));
    vi.stubEnv('STACK_LOCAL_IMAGE_REFS', 'true');

    const doc = await loadStackFromImage(`file://${tarball}`);

    expect(doc.metadata).toEqual({ name: 'packed', image: `file://${tarball}` });
  });
});

interface SeenRequest {
  url: string;
  rules: GuardedFetchRequestRules;
  headers: Headers;
}

const STACK_YAML = 'kind: Stack\nmetadata:\n  name: remote\n';
const LAYER = 'sha256:' + 'a'.repeat(64);
const GOOD_TAR = tarWith('stack.yaml', STACK_YAML);

const json = (body: unknown, contentType = 'application/json') =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': contentType } });

const manifestResponse = () =>
  json({ layers: [{ digest: LAYER }] }, 'application/vnd.oci.image.manifest.v1+json');

const bytes = (tar: Buffer) => new Response(new Uint8Array(tar), { status: 200 });

const redirect = (location: string, status = 307) => new Response(null, { status, headers: { location } });

/** A registry behind the real URL rules of the policy that the loader builds, with no network. */
function registry(handler: (url: URL, seen: SeenRequest[]) => Response | Promise<Response>) {
  const seen: SeenRequest[] = [];
  const policies: EgressPolicy[] = [];
  const limits: GuardedFetchLimits[] = [];
  const createFetch = (policy: EgressPolicy, fetchLimits: GuardedFetchLimits): GuardedFetch => {
    policies.push(policy);
    limits.push(fetchLimits);
    return async (rules, input, init) => {
      const check = checkEgressUrl(policy, rawUrlOf(input));
      if ('reason' in check) throw new GuardedFetchError(check.reason, check.detail);
      seen.push({ url: check.url.href, rules, headers: new Headers(init?.headers) });
      return handler(check.url, seen);
    };
  };
  return { createFetch, seen, policies, limits };
}

function openRegistry(blob: (url: URL, seen: SeenRequest[]) => Response | Promise<Response> = () => bytes(GOOD_TAR)) {
  return registry((url, seen) => {
    if (url.pathname === '/v2/') return new Response(null, { status: 200 });
    if (url.pathname.includes('/manifests/')) return manifestResponse();
    return blob(url, seen);
  });
}

function challengingRegistry(realm: string) {
  return registry((url) => {
    if (url.pathname === '/v2/') {
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': `Bearer realm="${realm}",service="reg"` },
      });
    }
    if (url.hostname !== 'registry.example.com') return json({ token: 'registry-token' });
    if (url.pathname.includes('/manifests/')) return manifestResponse();
    return bytes(GOOD_TAR);
  });
}

const kindOf = (url: string) => {
  const { pathname } = new URL(url);
  if (pathname === '/v2/') return 'probe';
  return pathname.includes('/manifests/') ? 'manifest' : 'blob';
};

const refusal = async (attempt: Promise<unknown>) => (await refusalOf(attempt)).reason;

const REF = 'oci://registry.example.com/team/stack:1';

describe('loadStackFromImage registry requests', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('loads stack.yaml from a public registry and applies stack limits to each kind of request', async () => {
    const reg = openRegistry();

    const doc = await loadStackFromImage(REF, { createFetch: reg.createFetch });

    expect(doc.metadata).toEqual({ name: 'remote', image: REF });
    const byKind = reg.seen.map((request) => [kindOf(request.url), request.rules]);
    expect(byKind).toEqual([
      ['probe', { requireJson: false, forwardAuthorization: false }],
      ['manifest', { requireJson: true, forwardAuthorization: true }],
      ['blob', { requireJson: false, forwardAuthorization: true, returnRedirects: true }],
    ]);
    expect(reg.limits[0]).toEqual(GUARDED_FETCH_LIMITS);
    expect(reg.limits[1]?.maxResponseBytes).toBe(64 * 1024 * 1024);
    expect(reg.limits[1]?.totalTimeoutMs).toBeGreaterThan(GUARDED_FETCH_LIMITS.totalTimeoutMs);
  });

  it('follows a CDN redirect of a blob, sending the registry token to the registry and never to the CDN hop', async () => {
    const hops: SeenRequest[] = [];
    const reg = challengingRegistry('https://auth.example.com/token');
    const createFetch = (policy: EgressPolicy, limits: GuardedFetchLimits): GuardedFetch => {
      const inner = reg.createFetch(policy, limits);
      return async (rules, input, init) => {
        const url = new URL(rawUrlOf(input));
        if (url.pathname.includes('/blobs/')) {
          hops.push({ url: url.href, rules, headers: new Headers(init?.headers) });
          return redirect('https://cdn.example.net/blob/abc');
        }
        if (url.hostname === 'cdn.example.net') {
          hops.push({ url: url.href, rules, headers: new Headers(init?.headers) });
          return bytes(GOOD_TAR);
        }
        return inner(rules, input, init);
      };
    };

    await loadStackFromImage(REF, { createFetch });

    const [registryHop, cdnHop] = hops;
    expect(registryHop?.rules.forwardAuthorization).toBe(true);
    expect(registryHop?.headers.get('authorization')).toBe('Bearer registry-token');
    expect(cdnHop?.rules.forwardAuthorization).toBe(false);
    expect(cdnHop?.headers.get('authorization')).toBeNull();
  });

  it.each([
    ['a loopback address', 'https://127.0.0.1/blob', 'ip-literal'],
    ['a cloud metadata address', 'https://169.254.169.254/latest/meta-data', 'ip-literal'],
    ['a single label host', 'https://metadata/blob', 'hostname'],
    ['a port outside the allowed ports', 'https://cdn.example.net:8443/blob', 'port'],
  ])('refuses a blob redirect to %s', async (_name, location, reason) => {
    const reg = openRegistry(() => redirect(location));

    expect(await refusal(loadStackFromImage(REF, { createFetch: reg.createFetch }))).toBe(reason);
    expect(reg.seen.map((request) => request.url)).not.toContain(location);
  });

  it('refuses a blob redirect over plain http', async () => {
    const reg = openRegistry(() => redirect('http://cdn.example.net/blob'));

    await expect(loadStackFromImage(REF, { createFetch: reg.createFetch })).rejects.toThrow(/unusable redirect/);
    expect(reg.seen.some((request) => request.url.startsWith('http://'))).toBe(false);
  });

  it('refuses a blob redirect that has no location', async () => {
    const reg = openRegistry(() => new Response(null, { status: 302 }));

    await expect(loadStackFromImage(REF, { createFetch: reg.createFetch })).rejects.toThrow(/unusable redirect/);
  });

  it('stops a blob after three redirect hops', async () => {
    const reg = openRegistry((_url, seen) => redirect(`https://cdn.example.net/hop/${seen.length}`));

    await expect(loadStackFromImage(REF, { createFetch: reg.createFetch })).rejects.toThrow(/too many redirects/);
    expect(reg.seen.filter((request) => request.url.includes('/hop/') || request.url.includes('/blobs/'))).toHaveLength(
      4,
    );
  });

  it('refuses a registry host that resolves to a private address, before any request leaves the hub', async () => {
    const resolve = vi.fn().mockResolvedValue([{ address: '10.0.0.1', family: 4 }]);
    const createFetch = (policy: EgressPolicy, limits: GuardedFetchLimits) =>
      createGuardedFetch({ policy, limits, resolve });

    expect(await refusal(loadStackFromImage(REF, { createFetch }))).toBe('address');
    expect(resolve).toHaveBeenCalledWith('registry.example.com');
  });

  it('refuses host.docker.internal when it resolves to a loopback address', async () => {
    const createFetch = (policy: EgressPolicy, limits: GuardedFetchLimits) =>
      createGuardedFetch({ policy, limits, resolve: () => Promise.resolve([{ address: '127.0.0.1', family: 4 }]) });

    expect(await refusal(loadStackFromImage('oci://host.docker.internal/team/stack:1', { createFetch }))).toBe(
      'address',
    );
  });

  it.each([
    ['localhost:5000', 'hostname'],
    ['127.0.0.1:5000', 'ip-literal'],
  ])('refuses the local registry %s unless local refs are enabled', async (host, reason) => {
    vi.stubEnv('STACK_LOCAL_IMAGE_REFS', '');
    vi.stubEnv('AUTH_BYPASS_ENABLED', '');
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', '');
    const reg = openRegistry();

    expect(await refusal(loadStackFromImage(`oci://${host}/team/stack:1`, { createFetch: reg.createFetch }))).toBe(
      reason,
    );
    expect(reg.seen).toHaveLength(0);
  });

  it('reads a local registry over http when local refs are enabled, and exempts only that origin', async () => {
    vi.stubEnv('STACK_LOCAL_IMAGE_REFS', 'true');
    vi.stubEnv('AUTH_BYPASS_ENABLED', '');
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', '');
    const reg = openRegistry();

    const doc = await loadStackFromImage('oci://localhost:5000/team/stack:1', { createFetch: reg.createFetch });

    expect(doc.metadata).toMatchObject({ name: 'remote' });
    expect(reg.seen[0]?.url).toBe('http://localhost:5000/v2/');
    expect(reg.policies[0]?.trustedOrigins).toEqual(new Set(['http://localhost:5000']));
    expect(reg.policies[0]?.allowAll).toBe(false);
  });

  it('still guards a token realm of a local registry that names an internal address', async () => {
    vi.stubEnv('STACK_LOCAL_IMAGE_REFS', 'true');
    vi.stubEnv('AUTH_BYPASS_ENABLED', '');
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', '');
    const reg = challengingRegistry('https://169.254.169.254/token');

    expect(await refusal(loadStackFromImage('oci://localhost:5000/team/stack:1', { createFetch: reg.createFetch }))).toBe(
      'ip-literal',
    );
  });

  it('opens the address rules only under the local auth bypass', async () => {
    vi.stubEnv('AUTH_BYPASS_ENABLED', 'true');
    vi.stubEnv('HH_ENV', 'dev');
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('STACK_LOCAL_IMAGE_REFS', '');
    const reg = openRegistry();

    await loadStackFromImage('oci://localhost:5000/team/stack:1', { createFetch: reg.createFetch });

    expect(reg.policies[0]?.allowAll).toBe(true);
    expect(reg.seen[0]?.url).toBe('http://localhost:5000/v2/');
  });

  it.each([
    '10.0.0.1#.localhost',
    '169.254.169.254?.localhost',
    'internal.example#.localhost:5000',
    'user@10.0.0.1.localhost',
    'internal.example\\.localhost',
  ])('refuses the registry %s that the URL parser reads as another host, with no request sent', async (host) => {
    vi.stubEnv('STACK_LOCAL_IMAGE_REFS', 'true');
    vi.stubEnv('AUTH_BYPASS_ENABLED', '');
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', '');
    const reg = openRegistry();

    await expect(loadStackFromImage(`oci://${host}/repo:tag`, { createFetch: reg.createFetch })).rejects.toThrow(
      /invalid registry host/,
    );
    expect(reg.seen).toHaveLength(0);
    expect(reg.policies).toHaveLength(0);
  });

  it('reads a public registry whose default https port is written out', async () => {
    vi.stubEnv('STACK_LOCAL_IMAGE_REFS', '');
    vi.stubEnv('AUTH_BYPASS_ENABLED', '');
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', '');
    const reg = openRegistry();

    await loadStackFromImage('oci://registry.example.com:443/team/stack:1', { createFetch: reg.createFetch });

    expect(reg.seen[0]?.url).toBe('https://registry.example.com/v2/');
  });

  it('keeps the text of a bad STACK_REGISTRY_ALLOWED_PORTS value out of the answer, and fails the boot check', async () => {
    vi.stubEnv('STACK_REGISTRY_ALLOWED_PORTS', 'abc');
    const reg = openRegistry();

    const error: unknown = await loadStackFromImage(REF, { createFetch: reg.createFetch }).then(
      () => undefined,
      (rejection: unknown) => rejection,
    );

    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : '').not.toContain('abc');
    expect(reg.seen).toHaveLength(0);
    expect(() => assertRegistryPolicyConfigured()).toThrow(/STACK_REGISTRY_ALLOWED_PORTS holds an invalid port: abc/);
  });

  it('allows a registry port only when STACK_REGISTRY_ALLOWED_PORTS names it', async () => {
    vi.stubEnv('STACK_REGISTRY_ALLOWED_PORTS', '');
    const refused = openRegistry();
    expect(
      await refusal(loadStackFromImage('oci://registry.example.com:5000/team/stack:1', { createFetch: refused.createFetch })),
    ).toBe('port');

    vi.stubEnv('STACK_REGISTRY_ALLOWED_PORTS', '5000');
    const allowed = openRegistry();
    await loadStackFromImage('oci://registry.example.com:5000/team/stack:1', { createFetch: allowed.createFetch });
    expect(allowed.seen[0]?.url).toBe('https://registry.example.com:5000/v2/');
  });
});

describe('loadStackFromImage registry auth realm', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    'http://auth.example.com/token',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/token',
    'https://[::1]/token',
    'https://localhost/token',
    'https://[::ffff:169.254.169.254]/token',
    'https://[::ffff:a9fe:a9fe]/token',
    'https://[::ffff:10.0.0.5]/token',
    'https://[::ffff:8.8.8.8]/token',
  ])('never sends the token request to the realm %s', async (realm) => {
    const reg = challengingRegistry(realm);

    await expect(loadStackFromImage(REF, { createFetch: reg.createFetch })).rejects.toBeInstanceOf(GuardedFetchError);

    expect(reg.seen.map((request) => request.url)).toEqual(['https://registry.example.com/v2/']);
  });

  it('refuses a realm on an .internal host', async () => {
    const reg = challengingRegistry('https://metadata.google.internal/token');

    await expect(loadStackFromImage(REF, { createFetch: reg.createFetch })).rejects.toThrow(/auth realm/);
    expect(reg.seen).toHaveLength(1);
  });

  it('refuses a realm that resolves to a private address', async () => {
    const reg = challengingRegistry('https://auth.example.com/token');
    const createFetch = (policy: EgressPolicy, limits: GuardedFetchLimits): GuardedFetch => {
      const inner = reg.createFetch(policy, limits);
      const guarded = createGuardedFetch({
        policy,
        limits,
        resolve: () => Promise.resolve([{ address: '10.1.2.3', family: 4 }]),
      });
      return (rules, input, init) =>
        new URL(rawUrlOf(input)).hostname === 'auth.example.com' ? guarded(rules, input, init) : inner(rules, input, init);
    };

    expect(await refusal(loadStackFromImage(REF, { createFetch }))).toBe('address');
  });

  it('follows an https realm on a public host, as Docker Hub and GHCR issue', async () => {
    const reg = challengingRegistry('https://auth.example.com/token');

    await loadStackFromImage(REF, { createFetch: reg.createFetch });

    const tokenRequest = reg.seen.find((request) => new URL(request.url).hostname === 'auth.example.com');
    expect(tokenRequest?.url).toMatch(/^https:\/\/auth\.example\.com\/token\?/);
    expect(tokenRequest?.rules).toEqual({ requireJson: true, forwardAuthorization: true });
  });
});

describe('loadStackFromImage layer limits', () => {
  const sizedManifest = (size: number) =>
    json({ layers: [{ digest: LAYER, size }] }, 'application/vnd.oci.image.manifest.v1+json');

  it('refuses a layer whose descriptor is over the stack image limit before downloading it', async () => {
    const reg = registry((url) => {
      if (url.pathname === '/v2/') return new Response(null, { status: 200 });
      if (url.pathname.includes('/manifests/')) return sizedManifest(64 * 1024 * 1024 + 1);
      return bytes(GOOD_TAR);
    });

    await expect(loadStackFromImage(REF, { createFetch: reg.createFetch })).rejects.toThrow(
      /is larger than the 67108864 byte stack image limit/,
    );
    expect(reg.seen.map((request) => kindOf(request.url))).toEqual(['probe', 'manifest']);
  });

  it('refuses an oversized layer that is not the first before downloading any layer', async () => {
    const reg = registry((url) => {
      if (url.pathname === '/v2/') return new Response(null, { status: 200 });
      if (url.pathname.includes('/manifests/')) {
        return json(
          { layers: [{ digest: LAYER, size: 10 }, { digest: LAYER, size: 64 * 1024 * 1024 + 1 }] },
          'application/vnd.oci.image.manifest.v1+json',
        );
      }
      return bytes(GOOD_TAR);
    });

    await expect(loadStackFromImage(REF, { createFetch: reg.createFetch })).rejects.toThrow(
      /is larger than the 67108864 byte stack image limit/,
    );
    expect(reg.seen.map((request) => kindOf(request.url))).toEqual(['probe', 'manifest']);
  });

  it('refuses an image with more layers than the stack image limit before downloading any layer', async () => {
    const reg = registry((url) => {
      if (url.pathname === '/v2/') return new Response(null, { status: 200 });
      if (url.pathname.includes('/manifests/')) {
        return json(
          { layers: Array.from({ length: 129 }, () => ({ digest: LAYER, size: 10 })) },
          'application/vnd.oci.image.manifest.v1+json',
        );
      }
      return bytes(GOOD_TAR);
    });

    await expect(loadStackFromImage(REF, { createFetch: reg.createFetch })).rejects.toThrow(
      /more than the 128 layers of the stack image limit/,
    );
    expect(reg.seen.map((request) => kindOf(request.url))).toEqual(['probe', 'manifest']);
  });

  it.each(['too-large', 'timeout'] as const)('names the stack image limit when a blob fails as %s', async (reason) => {
    const createFetch = (): GuardedFetch => async (_rules, input) => {
      if (rawUrlOf(input).includes('/blobs/')) throw new GuardedFetchError(reason, 'x');
      return rawUrlOf(input).includes('/manifests/') ? manifestResponse() : new Response(null, { status: 200 });
    };

    await expect(loadStackFromImage(REF, { createFetch })).rejects.toThrow(/not downloaded within the stack image limits/);
  });

  it('refuses a layer that expands past the decompression limit', { timeout: 30_000 }, async () => {
    const bomb = gzipSync(Buffer.alloc(256 * 1024 * 1024 + 1), { level: 1 });
    const reg = openRegistry(() => bytes(bomb));

    await expect(loadStackFromImage(REF, { createFetch: reg.createFetch })).rejects.toThrow(
      /a layer expands beyond the stack image limit/,
    );
  });
});
