import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import * as tar from 'tar';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  assertApiVersion,
  BundleError,
  computeBundleIndex,
  contentDigest,
  deriveRequires,
  packBundle,
  readBundle,
  unpackBundle,
  writeBundle,
  writeBundleIndex,
} from '../bundle-codec';
import { writeMinimalBundle } from './bundle-fixture';

const tmp = () => mkdtempSync(join(tmpdir(), 'bundle-'));
const writeMinimalBundleDir = () => {
  const dir = join(tmp(), 'unit');
  writeMinimalBundle(dir);
  return dir;
};

interface RawEntry {
  path: string;
  type: 'File' | 'SymbolicLink';
  linkpath?: string;
  body?: string;
}

function rawTgz(entries: RawEntry[]): string {
  const blocks = entries.flatMap(({ path, type, linkpath, body = '' }) => {
    const data = Buffer.from(body);
    const header = Buffer.alloc(512);
    new tar.Header({ path, type, linkpath, size: data.length, mode: 0o644, mtime: new Date(0) }).encode(header, 0);
    return [header, data, Buffer.alloc((512 - (data.length % 512)) % 512)];
  });
  const file = join(tmp(), 'raw.tgz');
  writeFileSync(file, gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)])));
  return file;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('bundle codec', () => {
  it('round-trips a bundle through a .tgz', async () => {
    const src = join(tmp(), 'unit');
    writeMinimalBundle(src);
    const out = join(tmp(), 'unit.tgz');
    const packed = await packBundle(src, out);
    const dest = tmp();
    await unpackBundle(out, dest);
    const bundle = readBundle(dest);
    expect(bundle.manifest.id).toBe('unit');
    expect(bundle.steps.steps[0]?.step).toBe('suite.run');
    expect(packed.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('writes a bundle with its layers, derived requires and index', () => {
    const src = readBundle(writeMinimalBundleDir());
    const dir = join(tmp(), 'out');
    writeBundle(dir, {
      ...src,
      baseline: {
        fleet: { apiVersion: 'hydraos.scenario/v1', kind: 'Fleet', nodes: [{ name: 'cpu-1' }, { name: 'cpu-2' }] },
      },
      assets: { 'note.txt': Buffer.from('hi') },
    });
    const back = readBundle(dir);
    expect(back.manifest.baseline.layers).toEqual(['fleet']);
    expect(back.manifest.requires).toMatchObject({ stepKinds: ['suite.run'], planes: ['vm'], minNodes: 2 });
    expect(back.assets['note.txt']?.toString()).toBe('hi');
  });

  it('needs the control center when a step calls the lab or the bundle carries a baseline layer', () => {
    const src = readBundle(writeMinimalBundleDir());
    const labStep = { step: 'lab.request', with: { route: 'getStatus' } };
    expect(deriveRequires(src).controlCenter).toBe(false);
    expect(deriveRequires({ ...src, steps: { ...src.steps, cleanup: [labStep] } }).controlCenter).toBe(true);
    expect(deriveRequires({ ...src, baseline: { knobs: { set: {} } } }).controlCenter).toBe(true);
  });

  it('gives the same content digest to the same files', async () => {
    const a = join(tmp(), 'unit');
    const b = join(tmp(), 'unit');
    writeMinimalBundle(a);
    writeMinimalBundle(b);
    const pa = await packBundle(a, join(tmp(), 'a.tgz'));
    const pb = await packBundle(b, join(tmp(), 'b.tgz'));
    expect(pa.contentDigest).toBe(pb.contentDigest);
  });

  it('hashes the index files as code-point-sorted compact json, the text jq -cS prints', () => {
    const [a, b] = ['a'.repeat(64), 'b'.repeat(64)];
    const files = { 'assets/a.txt': a, 'assets/A.txt': b, 'assets/10.txt': a, 'assets/1.txt': b };
    const jq = `{"assets/1.txt":"${b}","assets/10.txt":"${a}","assets/A.txt":"${b}","assets/a.txt":"${a}"}`;
    expect(contentDigest({ apiVersion: 'hydraos.scenario/v1', files })).toBe(
      createHash('sha256').update(jq).digest('hex'),
    );
  });

  it.each([
    ['with', false],
    ['without', true],
  ])('reads a trusted copy %s its index that holds .DS_Store and scenario.yaml~ under the clean digest', (_, dropIndex) => {
    const clean = writeMinimalBundleDir();
    if (dropIndex) rmSync(join(clean, 'bundle.index.json'));
    const copy = join(tmp(), 'unit');
    cpSync(clean, copy, { recursive: true });
    writeFileSync(join(copy, '.DS_Store'), 'finder');
    writeFileSync(join(copy, 'scenario.yaml~'), 'backup');
    const read = readBundle(copy, { trusted: true });
    expect(contentDigest(read.index)).toBe(contentDigest(readBundle(clean, { trusted: true }).index));
    expect(Object.keys(read.index.files)).toEqual(['params.schema.json', 'scenario.yaml', 'steps.yaml']);
  });

  it('refuses a stray file in a folder it does not trust', () => {
    const dir = writeMinimalBundleDir();
    writeFileSync(join(dir, '.DS_Store'), 'finder');
    expect(() => readBundle(dir)).toThrow("not allowed in a bundle: '.DS_Store'");
  });

  it('packs only the bundle files of a folder that holds strays, so the pack unpacks', async () => {
    const dir = writeMinimalBundleDir();
    writeFileSync(join(dir, '.DS_Store'), 'finder');
    const out = join(tmp(), 'unit.tgz');
    const packed = await packBundle(dir, out);
    const dest = tmp();
    await unpackBundle(out, dest);
    expect(readdirSync(dest).sort()).toEqual(['bundle.index.json', 'params.schema.json', 'scenario.yaml', 'steps.yaml']);
    expect(contentDigest(readBundle(dest).index)).toBe(packed.contentDigest);
  });

  it('removes the temp folder it made for a pack without an out file when the pack fails', async () => {
    const src = writeMinimalBundleDir();
    symlinkSync(join(src, 'steps.yaml'), join(src, 'link.yaml'));
    const scratch = tmp();
    vi.stubEnv('TMPDIR', scratch);
    await expect(packBundle(src)).rejects.toThrow("symlinks are not allowed in a bundle: 'link.yaml'");
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('refuses a file that changed after the index was written', () => {
    const dir = join(tmp(), 'unit');
    writeMinimalBundle(dir);
    writeFileSync(join(dir, 'steps.yaml'), 'apiVersion: hydraos.scenario/v1\nkind: Steps\nsteps:\n  - step: assert\n');
    expect(() => readBundle(dir)).toThrow(BundleError);
  });

  it.each([
    ['scenario.yaml', 'Scenario'],
    ['steps.yaml', 'Steps'],
  ])('refuses a hydraos.scenario/v2 %s with a bundle error that names the version this lab accepts', (file, kind) => {
    const dir = join(tmp(), 'unit');
    writeMinimalBundle(dir);
    const raw = readFileSync(join(dir, file), 'utf8').replace('hydraos.scenario/v1', 'hydraos.scenario/v2');
    writeMinimalBundle(dir, { [file]: raw });
    expect(() => readBundle(dir)).toThrow(BundleError);
    expect(() => readBundle(dir)).toThrow(
      `unsupported apiVersion hydraos.scenario/v2 for ${kind}; this lab accepts hydraos.scenario/v1`,
    );
  });

  it('accepts a document of this version and names a missing apiVersion', () => {
    expect(() => assertApiVersion({ apiVersion: 'hydraos.scenario/v1', kind: 'Scenario' }, 'Scenario')).not.toThrow();
    expect(() => assertApiVersion('not a mapping', 'ActiveOverlay')).toThrow(
      'unsupported apiVersion undefined for ActiveOverlay; this lab accepts hydraos.scenario/v1',
    );
  });

  it('reads a brokkr.scenario/v1 bundle and writes it back as hydraos.scenario/v1', () => {
    const docs = ['scenario.yaml', 'steps.yaml', 'baseline/stack.yaml'];
    const dir = writeMinimalBundleDir();
    const manifest = readFileSync(join(dir, 'scenario.yaml'), 'utf8');
    writeFileSync(join(dir, 'scenario.yaml'), `${manifest}\nbaseline: { layers: [knobs] }\n`);
    mkdirSync(join(dir, 'baseline'));
    writeFileSync(join(dir, 'baseline/stack.yaml'), 'apiVersion: hydraos.scenario/v1\nkind: StackKnobs\nset: {}\n');
    writeBundleIndex(dir);
    for (const file of docs)
      writeFileSync(join(dir, file), readFileSync(join(dir, file), 'utf8').replace('hydraos.scenario/v1', 'brokkr.scenario/v1'));
    writeFileSync(join(dir, 'bundle.index.json'), JSON.stringify({ ...computeBundleIndex(dir), apiVersion: 'brokkr.scenario/v1' }));

    const out = join(tmp(), 'out');
    writeBundle(out, readBundle(dir));

    for (const file of [...docs, 'bundle.index.json']) {
      const text = readFileSync(join(out, file), 'utf8');
      expect(text).toContain('hydraos.scenario/v1');
      expect(text).not.toContain('brokkr.scenario/v1');
    }
  });

  it.each([
    [
      'a duplicate author step id across the step lists',
      [
        'checks:',
        '  - id: a',
        '    step: assert',
        "    that: '${{ true }}'",
        'steps:',
        '  - id: a',
        '    step: assert',
        "    that: '${{ true }}'",
      ],
      "step id 'a' is used by both checks[0] and steps[0]",
    ],
    [
      'an author step id that equals the generated id of another step',
      [
        'steps:',
        '  - step: assert',
        "    that: '${{ true }}'",
        '  - id: step1',
        '    step: assert',
        "    that: '${{ true }}'",
      ],
      "step id 'step1' is used by both steps[0] and steps[1]",
    ],
  ])('refuses %s', (_title, lists, error) => {
    const dir = join(tmp(), 'unit');
    writeMinimalBundle(dir, {
      'steps.yaml': ['apiVersion: hydraos.scenario/v1', 'kind: Steps', ...lists].join('\n'),
    });
    expect(() => readBundle(dir)).toThrow(BundleError);
    expect(() => readBundle(dir)).toThrow(error);
  });

  it('refuses an entry outside the allowlist', async () => {
    const src = tmp();
    writeFileSync(join(src, 'evil.sh'), 'echo hi');
    const out = join(tmp(), 'evil.tgz');
    await tar.c({ gzip: true, cwd: src, file: out }, ['evil.sh']);
    await expect(unpackBundle(out, tmp())).rejects.toThrow("not allowed in a bundle: 'evil.sh'");
  });

  it.each([
    ['a symlink entry', { path: 'steps.yaml', type: 'SymbolicLink', linkpath: '/etc/passwd' } satisfies RawEntry],
    ['an entry that climbs out with ..', { path: 'assets/../../escape.txt', type: 'File', body: 'x' } satisfies RawEntry],
  ])('refuses %s before it extracts anything', async (_, entry) => {
    const dest = tmp();
    await expect(unpackBundle(rawTgz([{ path: 'scenario.yaml', type: 'File', body: 'x' }, entry]), dest)).rejects.toThrow(
      `not allowed in a bundle: '${entry.path}'`,
    );
    expect(readdirSync(dest)).toEqual([]);
  });

  it('refuses a bundle over 10 MB unpacked', async () => {
    const src = join(tmp(), 'unit');
    writeMinimalBundle(src, { 'assets/big.bin': 'x'.repeat(11 * 1024 * 1024) });
    const out = join(tmp(), 'big.tgz');
    await packBundle(src, out);
    await expect(unpackBundle(out, tmp())).rejects.toThrow('the bundle is larger than 10 MB unpacked');
  });

  it('refuses a file over 10 MB before it reads any entry', async () => {
    const out = join(tmp(), 'big.tgz');
    writeFileSync(out, Buffer.alloc(11 * 1024 * 1024));
    await expect(unpackBundle(out, tmp())).rejects.toThrow(/^the bundle is larger than 10 MB$/);
  });
});
