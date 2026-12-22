import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const REGISTRY = 'https://registry.npmjs.org';
export const COMPARED_MANIFEST_FIELDS = [
  'main',
  'types',
  'typesVersions',
  'exports',
  'files',
  'dependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'engines',
];
export const IGNORED_MANIFEST_FIELDS = [
  'name',
  'version',
  'description',
  'license',
  'repository',
  'keywords',
  'publishConfig',
  'scripts',
  'devDependencies',
];

// a field that no list names would change what a consumer loads with no drift
export function manifestFieldFailure(manifest) {
  const known = new Set([...COMPARED_MANIFEST_FIELDS, ...IGNORED_MANIFEST_FIELDS]);
  const unknown = Object.keys(manifest).filter((field) => !known.has(field));
  if (unknown.length === 0) return undefined;
  return `package.json has ${unknown.join(', ')}, which is neither compared nor ignored: add it to one of the two lists in scripts/published-release.mjs`;
}

export function changelogHeadingFailure(changelog, version) {
  const expected = `## ${version}`;
  const first = changelog.split('\n').find((line) => line.startsWith('## '));
  if (first?.trimEnd() === expected) return undefined;
  return `the first version heading of CHANGELOG.md is ${JSON.stringify(first ?? '<none>')}, not ${JSON.stringify(expected)}: package.json has version ${version}`;
}

export function versionStepFailure(version, latest) {
  const [major, minor, patch] = latest.split('.').map(Number);
  const next = [`${major}.${minor}.${patch + 1}`, `${major}.${minor + 1}.0`, `${major + 1}.0.0`];
  if (next.includes(version)) return undefined;
  return `version ${version} does not follow ${latest}, the latest version on npm: set ${next[0]}, ${next[1]} or ${next[2]} in package.json. Merge requests share a version until it is on npm, so add your entry under its heading in CHANGELOG.md`;
}

// key order decides nothing in these maps; in exports and typesVersions it decides what resolves
const UNORDERED_FIELDS = new Set(['dependencies', 'peerDependencies', 'peerDependenciesMeta', 'engines']);

function byKey(map) {
  if (map === null || typeof map !== 'object') return map;
  return Object.fromEntries(Object.entries(map).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function hasComparedContent(path) {
  return path === 'CHANGELOG.md' || path.startsWith('src/');
}

export function releaseFingerprint(packageDir) {
  const fingerprint = new Map();
  for (const entry of readdirSync(packageDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const path = relative(packageDir, file).split(sep).join('/');
    if (path === 'package.json') continue;
    // the compilers print dist differently, so only its paths count
    fingerprint.set(
      path,
      hasComparedContent(path) ? createHash('sha256').update(readFileSync(file)).digest('hex') : '',
    );
  }
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const fieldFailure = manifestFieldFailure(manifest);
  if (fieldFailure) throw new Error(fieldFailure);
  for (const field of COMPARED_MANIFEST_FIELDS) {
    fingerprint.set(
      `package.json#${field}`,
      JSON.stringify(UNORDERED_FIELDS.has(field) ? byKey(manifest[field]) : manifest[field]) ?? 'undefined',
    );
  }
  return fingerprint;
}

export function releaseDrift(published, packed) {
  const keys = new Set([...published.keys(), ...packed.keys()]);
  return [...keys].filter((key) => published.get(key) !== packed.get(key)).sort();
}

async function publishedManifest(url, options = {}) {
  const { fetch = globalThis.fetch, tries = 3, waitMs = 2000, timeoutMs = 30_000 } = options;
  let last = '';
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    if (attempt > 1) await sleep(waitMs);
    let response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
      continue;
    }
    if (response.status === 404) return undefined;
    if (!response.ok) {
      last = `status ${response.status}`;
      continue;
    }
    return (await response.json()) ?? {};
  }
  // an unknown answer must not read as unpublished
  throw new Error(`${url} gave no answer in ${tries} tries: ${last}`);
}

export async function publishedTarballUrl(name, version, options) {
  const url = `${REGISTRY}/${name}/${version}`;
  const manifest = await publishedManifest(url, options);
  if (manifest === undefined) return undefined;
  const tarball = manifest.dist?.tarball;
  if (typeof tarball !== 'string') throw new Error(`${url} answered 200 with no dist.tarball`);
  return tarball;
}

export async function latestPublishedVersion(name, options) {
  const url = `${REGISTRY}/${name}/latest`;
  const manifest = await publishedManifest(url, options);
  if (manifest === undefined) return undefined;
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error(`${url} answered 200 with no X.Y.Z version`);
  return manifest.version;
}
