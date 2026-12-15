import * as yaml from 'js-yaml';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as tar from 'tar';
import type { ZodType, ZodTypeDef } from 'zod';

import { isRecord } from '@repo/utils';
import {
  BASELINE_FILES,
  BASELINE_LAYER_ORDER,
  type BaselineLayerId,
  BUNDLE_FILES,
  BUNDLE_MAX_BYTES,
  type BundleFileIndex,
  BundleFileIndexSchema,
  canonicalJson,
  duplicateStepIdMessage,
  type ParamsDoc,
  ParamsDocSchema,
  PUBLIC_STEP_SPECS,
  type ReferenceResult,
  ReferenceResultSchema,
  SCENARIO_API_VERSION,
  type ScenarioManifest,
  ScenarioManifestSchema,
  type ScenarioRequires,
  ScenarioRequiresSchema,
  type ScenarioStep,
  type StepsDoc,
  StepsDocSchema,
  upgradeScenarioDoc,
} from '../../contract';

export class BundleError extends Error {}

const FIXED_FILES = new Set<string>([...Object.values(BUNDLE_FILES), ...Object.values(BASELINE_FILES)]);
// an asset segment may not be `.` or `..`, so an asset path never leaves the bundle folder
const ASSET_PATH = /^assets(\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+)+$/;
const isAllowed = (rel: string): boolean => FIXED_FILES.has(rel) || ASSET_PATH.test(rel);
const MAX_MB = BUNDLE_MAX_BYTES / (1024 * 1024);
const LAB_STEPS = new Set(PUBLIC_STEP_SPECS.filter((spec) => spec.requires.lab).map((spec) => spec.id));

export interface BundleSteps {
  steps: ScenarioStep[];
  checks: ScenarioStep[];
  cleanup: ScenarioStep[];
  target?: StepsDoc['target'];
}

/** What an author or a reader holds; `writeBundle` turns it into files. */
export interface Bundle {
  manifest: ScenarioManifest;
  params: ParamsDoc;
  baseline: Partial<Record<BaselineLayerId, unknown>>;
  steps: BundleSteps;
  assets: Record<string, Buffer>;
  reference: ReferenceResult | null;
}

export interface LoadedBundle extends Bundle {
  dir: string;
  index: BundleFileIndex;
  steps: StepsDoc;
}

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

// CORE_SCHEMA keeps an unquoted `date: 2026-10-17` a string; the default schema turns it into a Date
export const loadBundleYaml = (text: string): unknown =>
  upgradeScenarioDoc(yaml.load(text, { schema: yaml.CORE_SCHEMA }));

function listFiles(dir: string, prefix = ''): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new BundleError(`symlinks are not allowed in a bundle: '${rel}'`);
      return entry.isDirectory() ? listFiles(dir, rel) : [rel];
    })
    .sort();
}

// a checkout folder may hold strays such as .DS_Store or an editor backup; they are not part of the bundle
function bundleFiles(listing: readonly string[], trusted: boolean): string[] {
  const files = listing.filter((rel) => rel !== BUNDLE_FILES.index);
  if (trusted) return files.filter(isAllowed);
  const stray = files.find((rel) => !isAllowed(rel));
  if (stray !== undefined) throw new BundleError(`not allowed in a bundle: '${stray}'`);
  return files;
}

function indexOf(dir: string, files: readonly string[]): BundleFileIndex {
  const digests = Object.fromEntries(files.map((rel) => [rel, sha256(readFileSync(join(dir, rel)))]));
  return { apiVersion: SCENARIO_API_VERSION, files: digests };
}

/** Indexes the bundle files present in `dir` and ignores any other file. */
export function computeBundleIndex(dir: string): BundleFileIndex {
  return indexOf(dir, bundleFiles(listFiles(dir), true));
}

export function writeBundleIndex(dir: string): BundleFileIndex {
  const index = computeBundleIndex(dir);
  writeFileSync(join(dir, BUNDLE_FILES.index), `${JSON.stringify(index, null, 2)}\n`);
  return index;
}

/** Reproducible on any host with `jq -cS .files bundle.index.json | sha256sum`; `apiVersion` stays out of the identity. */
export function contentDigest(index: BundleFileIndex): string {
  return sha256(canonicalJson(index.files));
}

export function bundleDigest(tgzFile: string): string {
  return sha256(readFileSync(tgzFile));
}

/** Without `outFile` the pack lands in a fresh temp folder that the caller removes. */
export async function packBundle(
  dir: string,
  outFile?: string,
): Promise<{ tgz: string; digest: string; contentDigest: string; bytes: number }> {
  if (outFile === undefined) {
    const own = mkdtempSync(join(tmpdir(), 'scenario-pack-'));
    try {
      return await packBundle(dir, join(own, 'bundle.tgz'));
    } catch (error) {
      rmSync(own, { recursive: true, force: true });
      throw error;
    }
  }
  const index = writeBundleIndex(dir);
  const files = [BUNDLE_FILES.index, ...Object.keys(index.files)].sort();
  await tar.c({ gzip: true, portable: true, mtime: new Date(0), cwd: dir, file: outFile }, files);
  return {
    tgz: outFile,
    digest: bundleDigest(outFile),
    contentDigest: contentDigest(index),
    bytes: statSync(outFile).size,
  };
}

const allSteps = (steps: BundleSteps): ScenarioStep[] => [...steps.checks, ...steps.steps, ...steps.cleanup];

function knobPathsOf(doc: unknown): string[] {
  return isRecord(doc) && isRecord(doc.set) ? Object.keys(doc.set) : [];
}

function fleetNodeCount(doc: unknown): number {
  return isRecord(doc) && Array.isArray(doc.nodes) ? doc.nodes.length : 0;
}

/** The author's `requires`, plus what the content proves; a step that calls the lab or any baseline layer needs the control center. */
export function deriveRequires(bundle: Bundle): ScenarioRequires {
  const given = bundle.manifest.requires;
  const fleet = bundle.baseline.fleet;
  const steps = allSteps(bundle.steps);
  return ScenarioRequiresSchema.parse({
    ...given,
    stepKinds: [...new Set([...given.stepKinds, ...steps.map((s) => s.step)])].sort(),
    knobPaths: [...new Set([...given.knobPaths, ...knobPathsOf(bundle.baseline.knobs)])].sort(),
    planes: fleet === undefined ? given.planes : [...new Set([...given.planes, 'vm'])].sort(),
    minNodes: Math.max(given.minNodes, fleetNodeCount(fleet)),
    controlCenter:
      given.controlCenter ||
      steps.some((s) => LAB_STEPS.has(s.step)) ||
      BASELINE_LAYER_ORDER.some((layer) => bundle.baseline[layer] !== undefined),
  });
}

/** Writes every file of `bundle` into an empty `dir`, with the derived `requires`, `baseline.layers` and a fresh index. */
export function writeBundle(dir: string, bundle: Bundle): BundleFileIndex {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const put = (rel: string, text: string | Buffer) => {
    if (!isAllowed(rel)) throw new BundleError(`not allowed in a bundle: '${rel}'`);
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  const layers = BASELINE_LAYER_ORDER.filter((l) => bundle.baseline[l] !== undefined);
  const manifest = ScenarioManifestSchema.parse({
    ...bundle.manifest,
    baseline: { ...bundle.manifest.baseline, layers },
    requires: deriveRequires(bundle),
  });
  put(BUNDLE_FILES.manifest, yaml.dump(manifest, { noRefs: true, sortKeys: false }));
  put(BUNDLE_FILES.params, `${JSON.stringify(bundle.params, null, 2)}\n`);
  const steps = StepsDocSchema.parse({ apiVersion: SCENARIO_API_VERSION, kind: 'Steps', ...bundle.steps });
  put(BUNDLE_FILES.steps, yaml.dump(steps, { noRefs: true, sortKeys: false }));
  for (const layer of layers)
    put(BASELINE_FILES[layer], yaml.dump(bundle.baseline[layer], { noRefs: true, sortKeys: false }));
  for (const [rel, bytes] of Object.entries(bundle.assets)) put(`assets/${rel}`, bytes);
  if (bundle.reference)
    put(BUNDLE_FILES.reference, `${JSON.stringify(ReferenceResultSchema.parse(bundle.reference), null, 2)}\n`);
  return writeBundleIndex(dir);
}

export async function unpackBundle(tgzFile: string, destDir: string): Promise<void> {
  if (statSync(tgzFile).size > BUNDLE_MAX_BYTES) throw new BundleError(`the bundle is larger than ${MAX_MB} MB`);
  let total = 0;
  const problems: string[] = [];
  await tar.t({
    file: tgzFile,
    onReadEntry: (entry) => {
      total += entry.size ?? 0;
      if (entry.type !== 'File' || !isAllowed(entry.path)) problems.push(entry.path);
    },
  });
  if (problems.length > 0) throw new BundleError(`not allowed in a bundle: '${problems.join("', '")}'`);
  if (total > BUNDLE_MAX_BYTES) throw new BundleError(`the bundle is larger than ${MAX_MB} MB unpacked`);
  await tar.x({ file: tgzFile, cwd: destDir, strict: true, maxDepth: 8 });
}

function readText(dir: string, rel: string): string {
  try {
    return readFileSync(join(dir, rel), 'utf8');
  } catch {
    throw new BundleError(`the bundle has no '${rel}'`);
  }
}

function checkIndex(dir: string, index: BundleFileIndex, present: readonly string[]): void {
  const listed = Object.keys(index.files).sort();
  const extra = present.filter((rel) => !(rel in index.files));
  const missing = listed.filter((rel) => !present.includes(rel));
  const changed = listed.filter(
    (rel) => present.includes(rel) && sha256(readFileSync(join(dir, rel))) !== index.files[rel],
  );
  if (extra.length + missing.length + changed.length > 0)
    throw new BundleError(
      `bundle.index.json does not match the files: extra [${extra.join(', ')}], missing [${missing.join(', ')}], changed [${changed.join(', ')}]`,
    );
}

/** Runs before every document's schema parse; the one plug point for an up-converter once a second version exists. */
export function assertApiVersion(doc: unknown, kind: string): void {
  const found = isRecord(doc) ? doc.apiVersion : undefined;
  if (found !== SCENARIO_API_VERSION)
    throw new BundleError(
      `unsupported apiVersion ${String(found)} for ${kind}; this lab accepts ${SCENARIO_API_VERSION}`,
    );
}

export function parseVersioned<T>(schema: ZodType<T, ZodTypeDef, unknown>, doc: unknown, kind: string): T {
  const current = upgradeScenarioDoc(doc);
  assertApiVersion(current, kind);
  return schema.parse(current);
}

/** A trusted folder (a built-in or vendor root in the checkout) may omit its index, and its stray files are ignored. */
export function readBundle(dir: string, opts: { trusted?: boolean } = {}): LoadedBundle {
  const listing = listFiles(dir);
  const files = bundleFiles(listing, opts.trusted ?? false);
  const hasIndex = listing.includes(BUNDLE_FILES.index);
  const index =
    opts.trusted && !hasIndex
      ? indexOf(dir, files)
      : parseVersioned(BundleFileIndexSchema, JSON.parse(readText(dir, BUNDLE_FILES.index)), 'BundleFileIndex');
  if (hasIndex) checkIndex(dir, index, files);
  const manifest = parseVersioned(
    ScenarioManifestSchema,
    loadBundleYaml(readText(dir, BUNDLE_FILES.manifest)),
    'Scenario',
  );
  const params = ParamsDocSchema.parse(JSON.parse(readText(dir, BUNDLE_FILES.params)));
  const steps = parseVersioned(StepsDocSchema, loadBundleYaml(readText(dir, BUNDLE_FILES.steps)), 'Steps');
  const duplicate = duplicateStepIdMessage(steps);
  if (duplicate !== null) throw new BundleError(duplicate);
  const baseline: Partial<Record<BaselineLayerId, unknown>> = {};
  for (const layer of BASELINE_LAYER_ORDER)
    if (manifest.baseline.layers.includes(layer))
      baseline[layer] = loadBundleYaml(readText(dir, BASELINE_FILES[layer]));
  const assets = Object.fromEntries(
    Object.keys(index.files)
      .filter((rel) => rel.startsWith('assets/'))
      .map((rel) => [rel.slice('assets/'.length), readFileSync(join(dir, rel))]),
  );
  const referenceText = index.files[BUNDLE_FILES.reference] ? readText(dir, BUNDLE_FILES.reference) : '';
  const reference = referenceText
    ? parseVersioned(ReferenceResultSchema, JSON.parse(referenceText), 'ReferenceResult')
    : null;
  return { dir, index, manifest, params, steps, baseline, assets, reference };
}

export function isBundleDir(dir: string): boolean {
  try {
    return lstatSync(join(dir, BUNDLE_FILES.manifest)).isFile();
  } catch {
    return false;
  }
}
