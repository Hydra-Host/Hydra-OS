// dir:// and file:// refs read the hub filesystem: refused unless STACK_LOCAL_IMAGE_REFS=true (local dev only).
// Registry requests are https on 443, or on STACK_REGISTRY_ALLOWED_PORTS, which replaces 443. A layer over 64 MiB fails the image.

import { Logger } from '@nestjs/common';
import { isRecord } from '@repo/utils';
import { readFile } from 'fs/promises';
import { load as parseYaml } from 'js-yaml';
import { homedir } from 'os';
import { join } from 'path';
import { getErrorMessage } from 'src/common/error-utils';
import { resolveAuthBypassPolicy } from 'src/common/local-simulation';
import { gunzipSync } from 'zlib';
import { z } from 'zod';

import { redactEgressUrl, resolveEgressPolicy, type EgressPolicy } from '../common/egress/egress-policy';
import {
  createGuardedFetch,
  GUARDED_FETCH_LIMITS,
  GuardedFetchError,
  rawUrlOf,
  type GuardedFetch,
  type GuardedFetchLimits,
  type GuardedFetchRequestRules,
} from '../common/egress/guarded-fetch';

/** True if `ref` looks like a stack image location (vs. inline YAML/JSON). */
export function isStackImageRef(ref: string): boolean {
  return /^(oci|dir|file):\/\//.test(ref.trim());
}

export interface StackImageLoadOptions {
  /** Test seam: builds the fetch that every registry request goes through. */
  createFetch?: (policy: EgressPolicy, limits: GuardedFetchLimits) => GuardedFetch;
}

/** Stamps `metadata.image` with the ref so `path:` steps resolve back to this image. */
export async function loadStackFromImage(
  ref: string,
  options: StackImageLoadOptions = {},
): Promise<Record<string, unknown>> {
  const r = ref.trim();
  const doc = parseYaml(await readStackYaml(r, options));
  if (!isRecord(doc)) throw new Error('stack.yaml did not parse to an object');
  const metadata = isRecord(doc.metadata) ? doc.metadata : {};
  return { ...doc, metadata: { ...metadata, image: r } };
}

export class LocalImageRefRefusedError extends Error {
  constructor() {
    super('dir:// and file:// stack image refs are disabled on this hub');
    this.name = 'LocalImageRefRefusedError';
  }
}

function isLocalImageRef(ref: string): boolean {
  return ref.startsWith('dir://') || ref.startsWith('file://');
}

async function readStackYaml(ref: string, options: StackImageLoadOptions): Promise<string> {
  if (isLocalImageRef(ref) && process.env.STACK_LOCAL_IMAGE_REFS !== 'true') throw new LocalImageRefRefusedError();
  if (ref.startsWith('dir://')) {
    return readFile(join(ref.slice('dir://'.length), 'stack.yaml'), 'utf8');
  }
  if (ref.startsWith('file://')) {
    const tar = gunzipIfNeeded(await readFile(ref.slice('file://'.length)));
    const content = fileFromTar(tar, 'stack.yaml');
    if (content === undefined) throw new Error('image tarball does not contain stack.yaml at its root');
    return content.toString('utf8');
  }
  return readStackYamlFromRegistry(ref.replace(/^oci:\/\//, ''), options);
}

// ── native OCI registry v2 client ───────────────────────────────────────────

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
].join(', ');

const logger = new Logger('StackImageLoad');

const BLOB_LIMITS: GuardedFetchLimits = {
  connectTimeoutMs: GUARDED_FETCH_LIMITS.connectTimeoutMs,
  totalTimeoutMs: 60_000,
  maxResponseBytes: 64 * 1024 * 1024,
};
const MAX_LAYER_BYTES = BLOB_LIMITS.maxResponseBytes;
const MAX_LAYER_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const MAX_IMAGE_LAYERS = 128;
const MAX_BLOB_REDIRECTS = 3;

// The registry is named by the caller of the API, so each of its requests is a guarded request.
const PROBE_RULES: GuardedFetchRequestRules = { requireJson: false, forwardAuthorization: false };
const TOKEN_RULES: GuardedFetchRequestRules = { requireJson: true, forwardAuthorization: true };
const MANIFEST_RULES: GuardedFetchRequestRules = { requireJson: true, forwardAuthorization: true };
const BLOB_RULES: GuardedFetchRequestRules = { requireJson: false, forwardAuthorization: true, returnRedirects: true };
const BLOB_HOP_RULES: GuardedFetchRequestRules = {
  requireJson: false,
  forwardAuthorization: false,
  returnRedirects: true,
};

interface RegistryFetch {
  metadata: GuardedFetch;
  blob: GuardedFetch;
}

function allowsLocalRegistries(): boolean {
  return process.env.STACK_LOCAL_IMAGE_REFS === 'true' || resolveAuthBypassPolicy().relaxOrigins;
}

function registryPolicy(trustedOrigins: readonly string[]): EgressPolicy {
  return resolveEgressPolicy(process.env, {
    trustedOrigins,
    allowAll: resolveAuthBypassPolicy().relaxOrigins,
    allowedPortsVariable: 'STACK_REGISTRY_ALLOWED_PORTS',
  });
}

/** Throws when the registry egress variables do not parse, so a bad value fails the boot and not a tenant's request. */
export function assertRegistryPolicyConfigured(): void {
  registryPolicy([]);
}

function registryFetch(base: string, local: boolean, createFetch: StackImageLoadOptions['createFetch']): RegistryFetch {
  const create = createFetch ?? ((policy, limits) => createGuardedFetch({ policy, limits }));
  // Plain http and loopback registries are for local development: the operator opts in, and only that one origin is exempt.
  const localOrigin = local && allowsLocalRegistries() ? [new URL(base).origin] : [];
  let policy: EgressPolicy;
  try {
    policy = registryPolicy(localOrigin);
  } catch (error) {
    logger.error(`stack image registry egress configuration is invalid: ${getErrorMessage(error)}`);
    throw new Error('the stack image registry egress configuration is invalid');
  }
  const logged =
    (fetcher: GuardedFetch): GuardedFetch =>
    async (rules, input, init) => {
      try {
        return await fetcher(rules, input, init);
      } catch (error) {
        if (error instanceof GuardedFetchError) {
          logger.warn(
            `stack image registry request refused target=${JSON.stringify(redactEgressUrl(rawUrlOf(input)))} reason=${error.reason} detail=${JSON.stringify(error.detail)}`,
          );
        }
        throw error;
      }
    };
  return {
    metadata: logged(create(policy, GUARDED_FETCH_LIMITS)),
    blob: logged(create(policy, BLOB_LIMITS)),
  };
}

const OciManifestSchema = z.object({
  layers: z
    .array(z.object({ digest: z.string(), mediaType: z.string().optional(), size: z.number().optional() }))
    .optional(),
  manifests: z
    .array(
      z.object({
        digest: z.string(),
        platform: z.object({ os: z.string().optional(), architecture: z.string().optional() }).optional(),
      }),
    )
    .optional(),
});

type OciManifest = z.infer<typeof OciManifestSchema>;

const RegistryTokenSchema = z.object({
  token: z.string().optional(),
  access_token: z.string().optional(),
});

const DockerConfigSchema = z.object({
  auths: z
    .record(
      z.object({
        auth: z.string().optional(),
        username: z.string().optional(),
        password: z.string().optional(),
      }),
    )
    .optional(),
});

/** Pull `ref` and return its root `stack.yaml` text via the registry v2 HTTP API. */
async function readStackYamlFromRegistry(ref: string, options: StackImageLoadOptions): Promise<string> {
  const { registry, repo, reference } = parseRef(ref);
  const local = isLocalHostname(registryHostname(registry));
  const base = `${local && allowsLocalRegistries() ? 'http' : 'https'}://${registry}`;
  const net = registryFetch(base, local, options.createFetch);
  const auth = await authorize(net.metadata, base, registry, local, repo);

  let manifest = await fetchManifest(net.metadata, base, repo, reference, auth);
  if (manifest.manifests?.length) {
    const child = pickPlatformManifest(manifest);
    if (!child) throw new Error(`image index for "${ref}" has no usable manifest`);
    manifest = await fetchManifest(net.metadata, base, repo, child.digest, auth);
  }
  const layers = manifest.layers ?? [];
  if (!layers.length) throw new Error(`image "${ref}" has no layers`);

  if (layers.length > MAX_IMAGE_LAYERS) {
    throw new Error(`image has more than the ${MAX_IMAGE_LAYERS} layers of the stack image limit`);
  }
  const oversized = layers.find((layer) => layer.size !== undefined && layer.size > MAX_LAYER_BYTES);
  if (oversized) {
    throw new Error(
      `layer ${oversized.digest.slice(0, 19)}… is larger than the ${MAX_LAYER_BYTES} byte stack image limit`,
    );
  }

  // stack.yaml lives at the image root; later layers win (overlay semantics).
  let found: Buffer | undefined;
  for (const layer of layers) {
    const tar = gunzipIfNeeded(await fetchBlob(net.blob, base, repo, layer.digest, auth));
    const content = fileFromTar(tar, 'stack.yaml');
    if (content !== undefined) found = content;
  }
  if (found === undefined) throw new Error('image does not contain stack.yaml at its root');
  return found.toString('utf8');
}

interface ParsedRef {
  registry: string;
  repo: string;
  reference: string;
}

/** Split `registry/repo:tag` or `registry/repo@digest` into its parts. */
function parseRef(ref: string): ParsedRef {
  let rest = ref;
  let registry = 'registry-1.docker.io';
  const slash = rest.indexOf('/');
  if (slash !== -1) {
    const head = rest.slice(0, slash);
    // A leading segment with a dot/port (or `localhost`) is the registry host.
    if (head.includes('.') || head.includes(':') || head === 'localhost') {
      registry = head;
      rest = rest.slice(slash + 1);
    }
  }
  let reference = 'latest';
  const at = rest.indexOf('@');
  if (at !== -1) {
    reference = rest.slice(at + 1); // digest
    rest = rest.slice(0, at);
  } else {
    const colon = rest.lastIndexOf(':');
    if (colon > rest.lastIndexOf('/')) {
      reference = rest.slice(colon + 1); // tag
      rest = rest.slice(0, colon);
    }
  }
  if (!rest) throw new Error(`invalid OCI ref "${ref}": no repository`);
  return { registry, repo: rest, reference };
}

/** The host that the URL parser reads from the segment; a segment it reads as another host is refused. */
function registryHostname(registry: string): string {
  const invalid = new Error(`invalid registry host "${registry}"`);
  if (/[#?@\\\s]/.test(registry)) throw invalid;
  let url: URL;
  try {
    url = new URL(`https://${registry}`);
  } catch {
    throw invalid;
  }
  const lowered = registry.toLowerCase();
  if (url.host !== lowered && `${url.host}:443` !== lowered) throw invalid;
  return url.hostname;
}

/** Local registries serve plain HTTP. */
function isLocalHostname(host: string): boolean {
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    host === 'host.docker.internal' ||
    host.endsWith('.localhost')
  );
}

/** Resolve an Authorization header for the repo: bearer-token dance or basic. */
async function authorize(
  net: GuardedFetch,
  base: string,
  registry: string,
  local: boolean,
  repo: string,
): Promise<string | undefined> {
  const probe = await net(PROBE_RULES, `${base}/v2/`);
  if (probe.status !== 401) return undefined; // open registry (or error surfaced later)
  const challenge = probe.headers.get('www-authenticate') ?? '';
  const basic = await dockerBasicAuth(registry);
  if (/^bearer/i.test(challenge)) {
    const realm = challengeParam(challenge, 'realm');
    if (!realm) throw new Error(`registry ${registry}: malformed bearer challenge`);
    const url = new URL(realm);
    assertTrustedRealm(url, registry, local);
    const service = challengeParam(challenge, 'service');
    if (service) url.searchParams.set('service', service);
    url.searchParams.set('scope', `repository:${repo}:pull`);
    const res = await net(TOKEN_RULES, url, { headers: basic ? { Authorization: `Basic ${basic}` } : {} });
    if (!res.ok) throw new Error(`auth token from ${url.host}: ${res.status} ${res.statusText}`);
    const body = RegistryTokenSchema.parse(await res.json());
    const token = body.token ?? body.access_token;
    if (!token) throw new Error(`auth token from ${url.host}: empty response`);
    return `Bearer ${token}`;
  }
  if (/^basic/i.test(challenge)) {
    if (!basic) throw new Error(`registry ${registry} requires credentials; none found in docker config`);
    return `Basic ${basic}`;
  }
  return undefined;
}

// The realm comes from the registry's own response. The guarded fetch applies the address rules to it.
function assertTrustedRealm(realm: URL, registry: string, local: boolean): void {
  if (local) return;
  if (realm.hostname.toLowerCase().endsWith('.internal')) {
    throw new Error(`registry ${registry}: refusing untrusted auth realm ${realm.host}`);
  }
}

function challengeParam(challenge: string, key: string): string | undefined {
  return challenge.match(new RegExp(`${key}="([^"]*)"`, 'i'))?.[1];
}

// Inline docker-config credentials only; credential helpers would need a subprocess.
async function dockerBasicAuth(registry: string): Promise<string | undefined> {
  try {
    const cfg = DockerConfigSchema.parse(JSON.parse(await readFile(join(homedir(), '.docker', 'config.json'), 'utf8')));
    const auths = cfg.auths ?? {};
    const keys = [registry, `https://${registry}`, `http://${registry}`];
    if (registry === 'registry-1.docker.io' || registry === 'index.docker.io') {
      keys.push('https://index.docker.io/v1/', 'docker.io');
    }
    for (const k of keys) {
      const e = auths[k];
      if (!e) continue;
      if (e.auth) return e.auth;
      if (e.username && e.password) return Buffer.from(`${e.username}:${e.password}`).toString('base64');
    }
  } catch {
    // No readable docker config: pull anonymously.
  }
  return undefined;
}

async function fetchManifest(
  net: GuardedFetch,
  base: string,
  repo: string,
  ref: string,
  auth?: string,
): Promise<OciManifest> {
  const res = await net(MANIFEST_RULES, `${base}/v2/${repo}/manifests/${ref}`, {
    headers: withAuth({ Accept: MANIFEST_ACCEPT }, auth),
  });
  if (!res.ok) throw new Error(`manifest "${ref}": ${res.status} ${res.statusText}`);
  return OciManifestSchema.parse(await res.json());
}

// Blob GETs commonly 307 to a CDN. Each hop goes through the guarded fetch again, over https, and the
// registry token goes only to the registry.
async function fetchBlob(
  net: GuardedFetch,
  base: string,
  repo: string,
  digest: string,
  auth?: string,
): Promise<Buffer> {
  let url = `${base}/v2/${repo}/blobs/${digest}`;
  const name = `blob ${digest.slice(0, 19)}…`;
  try {
    let res = await net(BLOB_RULES, url, { headers: withAuth({}, auth) });
    for (let hops = 0; res.status >= 300 && res.status < 400; hops++) {
      if (hops >= MAX_BLOB_REDIRECTS) throw new Error(`${name}: too many redirects`);
      const location = res.headers.get('location');
      const next = location ? new URL(location, url) : undefined;
      if (!next || next.protocol !== 'https:') throw new Error(`${name}: unusable redirect`);
      url = next.href;
      res = await net(BLOB_HOP_RULES, url);
    }
    if (!res.ok) throw new Error(`${name}: ${res.status} ${res.statusText}`);
    return Buffer.from(await res.arrayBuffer());
  } catch (error) {
    if (error instanceof GuardedFetchError && (error.reason === 'too-large' || error.reason === 'timeout')) {
      throw new Error(
        `${name}: not downloaded within the stack image limits (${MAX_LAYER_BYTES} bytes, ${BLOB_LIMITS.totalTimeoutMs} ms)`,
      );
    }
    throw error;
  }
}

function withAuth(headers: Record<string, string>, auth?: string): Record<string, string> {
  return auth ? { ...headers, Authorization: auth } : headers;
}

function pickPlatformManifest(index: OciManifest): NonNullable<OciManifest['manifests']>[number] | undefined {
  const list = index.manifests ?? [];
  return (
    list.find((m) => m.platform?.os === 'linux' && m.platform?.architecture === 'amd64') ??
    list.find((m) => m.platform?.os === 'linux') ??
    list[0]
  );
}

// ── tar + gzip (in-process) ─────────────────────────────────────────────────

function gunzipIfNeeded(buf: Buffer): Buffer {
  if (buf.length < 2 || buf[0] !== 0x1f || buf[1] !== 0x8b) return buf;
  try {
    return gunzipSync(buf, { maxOutputLength: MAX_LAYER_UNCOMPRESSED_BYTES });
  } catch (error) {
    if (error instanceof RangeError) throw new Error('a layer expands beyond the stack image limit');
    throw error;
  }
}

// Handles ustar name+prefix and GNU long names; non-regular entries are skipped.
function fileFromTar(tar: Buffer, name: string): Buffer | undefined {
  let off = 0;
  let longName: string | undefined;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break; // end-of-archive zero block
    const ustarName = cstr(header, 0, 100);
    const prefix = cstr(header, 345, 155);
    const size = parseInt(cstr(header, 124, 12).trim() || '0', 8) || 0;
    const type = String.fromCharCode(header[156] || 0x30);
    const entryName = longName ?? (prefix ? `${prefix}/${ustarName}` : ustarName);
    longName = undefined;
    const dataStart = off + 512;
    if (type === 'L') {
      // GNU long name: this block's data is the next entry's full name.
      longName = cstr(tar.subarray(dataStart, dataStart + size), 0, size);
    } else if ((type === '0' || type === '\0') && normalizeTarName(entryName) === name) {
      return tar.subarray(dataStart, dataStart + size);
    }
    off = dataStart + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

function normalizeTarName(n: string): string {
  return n.replace(/^\.?\/+/, ''); // strip a leading ./ or /
}

function cstr(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}
