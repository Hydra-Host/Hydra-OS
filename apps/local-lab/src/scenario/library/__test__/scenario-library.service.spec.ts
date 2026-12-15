import { Logger } from '@nestjs/common';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PUBLIC_STEP_SPECS } from '../../../contract';
import { BundleError, packBundle } from '../../bundle/bundle-codec';
import type { ValidateContextSource } from '../../bundle/bundle-validate';
import { writeMinimalBundle } from '../../bundle/__test__/bundle-fixture';
import { ScenarioCollision, ScenarioLibraryService } from '../scenario-library.service';

const source: ValidateContextSource = {
  get: () => ({ stepSpecs: PUBLIC_STEP_SPECS, knob: () => undefined, routeExists: () => false, commit: 'abc' }),
};
const tmp = () => mkdtempSync(join(tmpdir(), 'lib-'));
const manifestOf = (id: string) =>
  [
    'apiVersion: hydraos.scenario/v1',
    'kind: Scenario',
    `id: ${id}`,
    'version: 1.0.0',
    'title: Unit',
    'author: hydraos',
    'authoredOn: { commit: abc, date: 2026-10-17 }',
  ].join('\n');

let builtin: string;
let user: string;
let library: ScenarioLibraryService;

beforeEach(() => {
  builtin = tmp();
  user = tmp();
  writeMinimalBundle(join(builtin, 'unit'));
  library = new ScenarioLibraryService({ builtin, vendor: [], user }, source);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function packed(extraSteps?: string): Promise<string> {
  const dir = join(tmp(), 'unit');
  writeMinimalBundle(
    dir,
    extraSteps === undefined
      ? {}
      : { 'steps.yaml': `apiVersion: hydraos.scenario/v1\nkind: Steps\nsteps:\n  - step: assert\n    that: '${extraSteps}'\n` },
  );
  const file = join(tmp(), 'unit.tgz');
  await packBundle(dir, file);
  return file;
}

describe('ScenarioLibraryService', () => {
  it('lists the built-in folders read-only', () => {
    const entries = library.list();
    expect(entries.map((e) => [e.id, e.root])).toEqual([['unit', 'builtin']]);
  });

  it('lists a built-in that holds a .DS_Store and an editor backup under the digest of its clean copy', async () => {
    const clean = library.get({ id: 'unit' }).entry.contentDigest;
    writeFileSync(join(builtin, 'unit', '.DS_Store'), 'finder');
    writeFileSync(join(builtin, 'unit', 'scenario.yaml~'), 'backup');
    await library.reload();
    expect(library.list().map((e) => [e.id, e.root, e.contentDigest])).toEqual([['unit', 'builtin', clean]]);
  });

  it('does not list a dot-prefixed folder under a root, such as a staged save', async () => {
    writeMinimalBundle(join(builtin, '.smoke.tmp'), { 'scenario.yaml': manifestOf('smoke') });
    await library.reload();
    expect(library.list().map((e) => e.id)).toEqual(['unit']);
  });

  it('throws when a built-in bundle cannot be read, naming its folder', async () => {
    writeMinimalBundle(join(builtin, 'broken'), { 'steps.yaml': 'apiVersion: hydraos.scenario/v2\nkind: Steps\n' });
    await library.reload();
    expect(() => library.list()).toThrow(`the built-in bundle ${join(builtin, 'broken')} cannot be read`);
  });

  it('lists an unreadable vendor bundle and user entry as problems and keeps the rest', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const vendor = join(tmp(), 'acme', 'scenarios');
    writeMinimalBundle(join(vendor, 'broken'), { 'steps.yaml': 'apiVersion: hydraos.scenario/v2\nkind: Steps\n' });
    writeFileSync(join(user, 'index.json'), JSON.stringify({ gone: { '1.0.0': 'f'.repeat(64) } }));
    const withVendor = new ScenarioLibraryService({ builtin, vendor: [vendor], user }, source);
    expect(withVendor.list().map((e) => e.id)).toEqual(['unit']);
    expect(withVendor.problems()).toEqual([
      {
        rootId: 'vendor:acme',
        ref: 'broken',
        message: 'unsupported apiVersion hydraos.scenario/v2 for Steps; this lab accepts hydraos.scenario/v1',
      },
      { rootId: 'user', ref: 'gone@1.0.0', message: expect.stringContaining('ENOENT') },
    ]);
  });

  it('lists a corrupt user index as a problem of the user root', () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    writeFileSync(join(user, 'index.json'), '{"unit": {');
    expect(library.problems()).toEqual([
      { rootId: 'user', ref: 'index.json', message: expect.stringContaining(join(user, 'index.json')) },
    ]);
  });

  it('treats an import of the same content as a no-op', async () => {
    const first = await library.importFile(await packed());
    expect(first.created).toBe(false);
    expect(library.list()).toHaveLength(1);
  });

  it('refuses the same id and version with other content, and forks on request', async () => {
    const file = await packed('${{ true }}');
    await expect(library.importFile(file)).rejects.toBeInstanceOf(ScenarioCollision);
    const forked = await library.importFile(file, { fork: true });
    expect(forked.item.entry.id).toBe('unit-hydraos');
    expect(library.get({ id: 'unit-hydraos' }).entry.root).toBe('user');
  });

  it('carries both sides of a collision, with each digest, author and authored-on date', async () => {
    const existing = library.get({ id: 'unit' }).entry.contentDigest;
    const dir = join(tmp(), 'unit');
    writeMinimalBundle(dir, {
      'steps.yaml': "apiVersion: hydraos.scenario/v1\nkind: Steps\nsteps:\n  - step: assert\n    that: '${{ true }}'\n",
    });
    const file = join(tmp(), 'unit.tgz');
    const { contentDigest: incoming } = await packBundle(dir, file);
    const collision = await library.importFile(file).then(
      () => null,
      (error: unknown) => (error instanceof ScenarioCollision ? error.collision : null),
    );
    const authoredOn = { commit: 'abc', date: '2026-10-17' };
    expect(collision).toEqual({
      id: 'unit',
      version: '1.0.0',
      existing: { contentDigest: existing, author: 'hydraos', authoredOn },
      incoming: { contentDigest: incoming, author: 'hydraos', authoredOn },
    });
    expect(incoming).not.toBe(existing);
  });

  it('forks a 62-character id into a valid 63-character id that keeps the author suffix', async () => {
    const long = `a${'b'.repeat(61)}`;
    const manifest = (title: string) =>
      [
        'apiVersion: hydraos.scenario/v1',
        'kind: Scenario',
        `id: ${long}`,
        'version: 1.0.0',
        `title: ${title}`,
        'author: hydraos',
        'authoredOn: { commit: abc, date: 2026-10-17 }',
      ].join('\n');
    writeMinimalBundle(join(builtin, long), { 'scenario.yaml': manifest('Long') });
    library.reload();
    const dir = join(tmp(), long);
    writeMinimalBundle(dir, { 'scenario.yaml': manifest('Other') });
    const file = join(tmp(), 'long.tgz');
    await packBundle(dir, file);

    const forked = await library.importFile(file, { fork: true });

    expect(forked.item.entry.id).toBe(`a${'b'.repeat(54)}-hydraos`);
  });

  it('duplicates a built-in into the user library under a new id', async () => {
    const copy = await library.duplicate({ id: 'unit' }, 'unit-mine');
    expect(copy.entry).toMatchObject({ id: 'unit-mine', version: '1.0.0', root: 'user' });
  });

  it('exports a built-in that imports back into another library', async () => {
    const { fileName, bytes } = await library.exportFile({ id: 'unit' });
    expect(fileName).toBe('unit-1.0.0.tgz');
    const file = join(tmp(), fileName);
    writeFileSync(file, bytes);
    const other = new ScenarioLibraryService({ builtin: tmp(), vendor: [], user: tmp() }, source);
    const result = await other.importFile(file);
    expect(result).toMatchObject({ created: true, item: { entry: { id: 'unit', root: 'user' } } });
  });

  it('exports a user bundle as its stored bytes, which import into another library under the same digest', async () => {
    const entry = await library.importBundle(await packed('${{ true }}'), { fork: true });
    const exported = await library.exportFile({ id: 'unit-hydraos' });
    expect(exported).toMatchObject({ fileName: 'unit-hydraos-1.0.0.tgz', digest: entry.digest });
    expect(exported.bytes.equals(readFileSync(join(user, `${entry.digest}.tgz`)))).toBe(true);
    const file = join(tmp(), exported.fileName);
    writeFileSync(file, exported.bytes);
    const other = new ScenarioLibraryService({ builtin: tmp(), vendor: [], user: tmp() }, source);
    await expect(other.importFile(file)).resolves.toMatchObject({
      created: true,
      item: { entry: { id: 'unit-hydraos', digest: entry.digest, root: 'user' } },
    });
  });

  it('refuses an import that fails validation', async () => {
    const dir = join(tmp(), 'bad');
    writeMinimalBundle(dir, {
      'steps.yaml': 'apiVersion: hydraos.scenario/v1\nkind: Steps\nsteps:\n  - step: warp.drive\n',
      'assets/note.txt': 'x',
    });
    const file = join(tmp(), 'bad.tgz');
    await packBundle(dir, file);
    await expect(library.importFile(file)).rejects.toThrow("missing step kind 'warp.drive'");
  });

  it('refuses an import whose params schema the run-time validator cannot compile, as a bundle error', async () => {
    const dir = join(tmp(), 'bad-params');
    writeMinimalBundle(dir, {
      'scenario.yaml': manifestOf('bad-params'),
      'params.schema.json': JSON.stringify({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { retries: { type: 'string', minimum: 1 } },
      }),
    });
    const file = join(tmp(), 'bad-params.tgz');
    await packBundle(dir, file);
    const refused = library.importFile(file);
    await expect(refused).rejects.toBeInstanceOf(BundleError);
    await expect(refused).rejects.toThrow(/^params\.schema\.json: .*minimum/);
    expect(library.list().map((e) => e.id)).toEqual(['unit']);
  });

  it('names its roots and finds an imported bundle by id, version and digest', async () => {
    expect(library.roots().map((r) => [r.id, r.kind])).toEqual([
      ['builtin', 'builtin'],
      ['user', 'user'],
    ]);
    const entry = await library.importBundle(await packed('${{ 1 == 1 }}'), { fork: true });
    expect(entry).toMatchObject({ id: 'unit-hydraos', version: '1.0.0', rootId: 'user' });
    expect(library.find('unit-hydraos', '1.0.0')).toEqual(entry);
    expect(library.byDigest(entry.digest)).toEqual(entry);
    expect(library.find('unit-hydraos', '9.9.9')).toBeNull();
  });

  it('sees an import another service instance made, without a reload', async () => {
    const other = new ScenarioLibraryService({ builtin, vendor: [], user }, source);
    expect(other.find('unit-hydraos', '1.0.0')).toBeNull();
    await library.importFile(await packed('${{ true }}'), { fork: true });
    expect(other.find('unit-hydraos', '1.0.0')).toMatchObject({ rootId: 'user' });
  });

  it('stores one entry and refuses the other when two instances import one id and version at once', async () => {
    const twin = async (that: string) => {
      const dir = join(tmp(), 'twin');
      writeMinimalBundle(dir, {
        'scenario.yaml': manifestOf('twin'),
        'steps.yaml': `apiVersion: hydraos.scenario/v1\nkind: Steps\nsteps:\n  - step: assert\n    that: '${that}'\n`,
      });
      const file = join(tmp(), 'twin.tgz');
      await packBundle(dir, file);
      return file;
    };
    const other = new ScenarioLibraryService({ builtin, vendor: [], user }, source);
    other.list();
    const [first, second] = [await twin('${{ true }}'), await twin('${{ 1 == 1 }}')];

    const results = await Promise.allSettled([library.importFile(first), other.importFile(second)]);

    const stored = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.item.entry.digest] : []));
    const refused = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
    expect(stored).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toBeInstanceOf(ScenarioCollision);
    expect(JSON.parse(readFileSync(join(user, 'index.json'), 'utf8'))).toEqual({ twin: { '1.0.0': stored[0] } });
  });

  it('sees a folder written by another writer after reload', async () => {
    library.list();
    writeMinimalBundle(join(builtin, 'later'), {
      'scenario.yaml': [
        'apiVersion: hydraos.scenario/v1',
        'kind: Scenario',
        'id: later',
        'version: 1.0.0',
        'title: Later',
        'author: hydraos',
        'authoredOn: { commit: abc, date: 2026-10-17 }',
      ].join('\n'),
    });
    expect(library.find('later', '1.0.0')).toBeNull();
    await library.reload();
    expect(library.find('later', '1.0.0')).toMatchObject({ rootId: 'builtin' });
  });

  it('reads a corrupt user index as an empty user root with one warning, and still lists the other roots', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const vendor = join(tmp(), 'acme', 'scenarios');
    writeMinimalBundle(join(vendor, 'unit'));
    const index = join(user, 'index.json');
    writeFileSync(index, '{"unit": {');
    const withVendor = new ScenarioLibraryService({ builtin, vendor: [vendor], user }, source);
    expect(withVendor.list().map((e) => [e.id, e.root])).toEqual([
      ['unit', 'builtin'],
      ['unit', 'vendor'],
    ]);
    expect(withVendor.get({ id: 'unit' }).rootId).toBe('builtin');
    expect(withVendor.find('unit', '1.0.0')).toMatchObject({ rootId: 'builtin' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(index));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/JSON/));
  });

  it('refuses an import and a duplicate that would overwrite a corrupt user index', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const index = join(user, 'index.json');
    writeFileSync(index, '{"unit": {');
    await expect(library.importFile(await packed('${{ true }}'), { fork: true })).rejects.toThrow(index);
    await expect(library.duplicate({ id: 'unit' }, 'unit-mine')).rejects.toThrow(index);
    expect(readFileSync(index, 'utf8')).toBe('{"unit": {');
    expect(readdirSync(user)).toEqual(['index.json']);
  });

  it('keeps the user library 0700 and its index 0600 after an import', async () => {
    chmodSync(user, 0o755);
    await library.importFile(await packed('${{ true }}'), { fork: true });
    expect(statSync(user).mode & 0o777).toBe(0o700);
    expect(statSync(join(user, 'index.json')).mode & 0o777).toBe(0o600);
    expect(readdirSync(user).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('removes its work directories after an import, a fork and a duplicate', async () => {
    const same = await packed();
    const other = await packed('${{ true }}');
    const scratch = tmp();
    vi.stubEnv('TMPDIR', scratch);
    await library.importFile(same);
    await library.importFile(other, { fork: true });
    await library.duplicate({ id: 'unit' }, 'unit-mine');
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('removes its work directory when an import fails validation', async () => {
    const dir = join(tmp(), 'bad');
    writeMinimalBundle(dir, { 'steps.yaml': 'apiVersion: hydraos.scenario/v1\nkind: Steps\nsteps:\n  - step: warp.drive\n' });
    const file = join(tmp(), 'bad.tgz');
    await packBundle(dir, file);
    const scratch = tmp();
    vi.stubEnv('TMPDIR', scratch);
    await expect(library.importFile(file)).rejects.toThrow("missing step kind 'warp.drive'");
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('leaves no temp folder behind after exporting a built-in', async () => {
    const scratch = tmp();
    vi.stubEnv('TMPDIR', scratch);
    await library.exportFile({ id: 'unit' });
    expect(readdirSync(scratch)).toEqual([]);
  });
});
