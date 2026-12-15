// Proves that only the stg hub turns on registration token delivery, and only in the admin task.
// The nomad and go tests skip when the binary is not on the PATH.
import { envTemplateKeys } from '@repo/utils';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GO_RENDER_MAIN,
  groupBody,
  hasTemplate,
  nomadDir,
  readTemplate,
  readTemplateIfPresent,
  renderHubJobMeta,
} from './env-template-test-helpers';

const FLAG = 'ZONE_REGISTRATION_TOKEN_DELIVERY_ENABLED';
const META = 'zone_registration_token_delivery';
const GUARD = `{{- if eq (env "NOMAD_META_${META}") "true" }}`;
const hasNomad = spawnSync('nomad', ['version'], { stdio: 'ignore' }).status === 0;
const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
const hasFiles = hasTemplate('hub.hcl') && hasTemplate('admin.env.tpl');
const rendersIn = (group: string, name: string) =>
  groupBody(readTemplate('hub.hcl'), group).includes(`file("nomad/${name}")`);

describe.skipIf(!hasFiles)('nomad/admin.env.tpl registration token delivery block', () => {
  const template = readTemplateIfPresent('admin.env.tpl');

  it('renders the flag inside one guard on the job meta, and nowhere else', () => {
    const start = template.indexOf(GUARD);
    const guarded = template.slice(start, template.indexOf('{{- end }}', start));

    expect(start).toBeGreaterThanOrEqual(0);
    expect(template.split(GUARD)).toHaveLength(2);
    expect(guarded).toContain(`\n${FLAG}=true\n`);
    expect(envTemplateKeys(guarded).has(FLAG)).toBe(true);
    expect(envTemplateKeys(template.replace(guarded, '')).has(FLAG)).toBe(false);
  });

  it('keeps no commented-out copy of the flag', () => {
    expect(template).not.toMatch(new RegExp(`^#.*${FLAG}`, 'm'));
  });

  it('is set by no other template, so the app and staff tasks never get it', () => {
    for (const name of readdirSync(nomadDir).filter((file) => file.endsWith('.tpl')))
      expect(envTemplateKeys(readTemplateIfPresent(name)).has(FLAG) && name !== 'admin.env.tpl', name).toBe(false);
    expect(rendersIn('admin', 'admin.env.tpl')).toBe(true);
    expect(rendersIn('app', 'admin.env.tpl')).toBe(false);
    expect(rendersIn('staff', 'admin.env.tpl')).toBe(false);
  });

  it('is not switched on by the instance job, which sets no such meta', () => {
    expect(readTemplateIfPresent('instance.hcl')).not.toContain(META);
  });
});

describe.skipIf(!hasFiles)('per-env switch of registration token delivery in nomad/hub.hcl', () => {
  const job = readTemplateIfPresent('hub.hcl');

  it('turns delivery on in stg only, so turning prod on fails this spec', () => {
    expect(job).toContain(`${META}_by_env = { dev = false, stg = true, prod = false }`);
  });

  it('reads the map for the env of the job, off for an env the map does not name', () => {
    expect(job).toMatch(new RegExp(`^\\s*${META}\\s+= lookup\\(local\\.${META}_by_env, var\\.hh_env, false\\)$`, 'm'));
  });

  it('passes the switch to the job meta once', () => {
    expect(job.match(new RegExp(`^\\s*${META}\\s+= local\\.${META}$`, 'gm'))).toHaveLength(1);
  });
});

describe.skipIf(!hasFiles || !hasNomad)('rendered hub job meta (nomad job run -output, offline)', () => {
  it.each([
    ['dev', 'false'],
    ['stg', 'true'],
    ['prod', 'false'],
  ])('renders the meta of %s as %s', (env, value) => {
    expect(renderHubJobMeta(env)[META]).toBe(value);
  });
});

describe.skipIf(!hasFiles || !hasGo)('admin.env.tpl rendered through Go text/template', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'token-delivery-render-'));
    writeFileSync(join(dir, 'main.go'), GO_RENDER_MAIN);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const render = (metaValue: string | undefined): string => {
    const fixture = { Meta: metaValue === undefined ? {} : { [`NOMAD_META_${META}`]: metaValue }, Record: null };
    const result = spawnSync('go', ['run', 'main.go', resolve(nomadDir, 'admin.env.tpl'), JSON.stringify(fixture)], {
      cwd: dir,
      encoding: 'utf8',
    });

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    return result.stdout;
  };
  const lines = (output: string) => output.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('#'));

  it('renders the flag as one line when the meta is true', () => {
    expect(lines(render('true'))).toContain(`${FLAG}=true`);
    expect(render('true')).toMatch(new RegExp(`\\n${FLAG}=true\\n`));
  });

  it.each([undefined, '', 'false', 'TRUE', '1', 'yes'])('renders no flag when the meta is %j', (value) => {
    expect(render(value)).not.toContain(FLAG);
  });

  it('adds only the flag line, with no stray blank line', () => {
    const on = render('true').split('\n');
    const off = render('false').split('\n');

    expect(on.filter((line) => line !== `${FLAG}=true`)).toEqual(off);
  });
});
