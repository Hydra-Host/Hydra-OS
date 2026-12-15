// Proves: the hub job has a staff group of one allocation that alone holds the staff front and alone renders staff.env.tpl.
// Setup: reads the files of nomad/ as text.
import { envTemplateKeys } from '@repo/utils';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { groupBody, hasTemplate, nomadDir, readTemplate } from './env-template-test-helpers';

const VARS_FILES = hasTemplate('nomadvars')
  ? readdirSync(resolve(nomadDir, 'nomadvars')).filter((name) => name.endsWith('.nomadvars'))
  : [];
const job = () => readTemplate('hub.hcl');
const checksOf = (body: string) =>
  [...body.matchAll(/^( *)check \{\n[\s\S]*?\n\1\}/gm)].map((match) =>
    match[0]
      .split('\n')
      .map((line) => line.trim())
      .join('\n'),
  );
const templatesOf = (body: string) =>
  [...body.matchAll(/file\("nomad\/([^"]+)"\)/g)].flatMap((match) => (match[1] === undefined ? [] : [match[1]])).sort();
const destinationsOf = (body: string) =>
  [...body.matchAll(/destination\s+= "([^"]+)"/g)]
    .flatMap((match) => (match[1] === undefined ? [] : [match[1]]))
    .sort();
const taskBody = (group: string) => {
  const body = groupBody(job(), group);
  const start = body.indexOf('    task "app" {\n');
  return body.slice(start, body.indexOf('\n    }\n', start));
};
const STAFF_TEMPLATE = [
  '      template {',
  '        data        = file("nomad/staff.env.tpl")',
  '        destination = "secrets/staff.env"',
  '        env         = true',
  '        change_mode = "restart"',
  '      }',
].join('\n');

// The one template of the app task that the staff task does not render: the staff group does not use the zone setup
// records, so it does not hold the Redis credential key either (see zone-redis.env.tpl).
const ZONE_REDIS_TEMPLATE = [
  '      template {',
  '        data        = file("nomad/zone-redis.env.tpl")',
  '        destination = "secrets/zone-redis.env"',
  '        env         = true',
  '        change_mode = "restart"',
  '      }',
].join('\n');
const APP_ONLY_TEMPLATE = 'zone-redis.env.tpl';
const APP_ONLY_DESTINATION = 'secrets/zone-redis.env';

describe.skipIf(!hasTemplate('hub.hcl'))('staff group of the hub job', () => {
  it('holds the group at one allocation in the job file', () => {
    expect(groupBody(job(), 'staff')).toMatch(/^group "staff" \{\n\s+count\s+= var\.resources\.staff\.count\n/);
    expect(job()).toContain('condition     = var.resources.staff.count == 1');
    expect(groupBody(job(), 'staff')).not.toMatch(/canary|update \{/);
  });

  it('keeps the canary set out of the update block of the job, which the staff group takes', () => {
    const update = job().match(/\n {2}update \{\n[\s\S]*?\n {2}\}/)?.[0] ?? '';
    expect(update).toMatch(/max_parallel\s+=\s+1\n/);
    expect(update).not.toMatch(/canary|auto_promote/);
  });

  it.each(['app', 'admin'])('gives the %s group a canary for each allocation', (group) => {
    const update = groupBody(job(), group).match(/\n {4}update \{\n[\s\S]*?\n {4}\}/)?.[0] ?? '';
    expect(update).toContain(`max_parallel = var.resources.${group}.count`);
    expect(update).toContain(`canary       = var.resources.${group}.count`);
    expect(update).toContain('auto_promote = true');
  });

  it('finds the nomadvars files of the hub job', () => {
    expect(VARS_FILES.length).toBeGreaterThan(0);
  });

  it.each(VARS_FILES)('gives %s one staff allocation', (file) => {
    expect(readTemplate(`nomadvars/${file}`)).toMatch(
      /\n {2}staff = \{\n\s+count\s+= 1\n\s+cores\s+= \d+\n\s+memory\s+= \d+\n {2}\}/,
    );
  });

  it('runs the hub image under its own log tag', () => {
    const staff = groupBody(job(), 'staff');
    expect(staff).toContain('image      = var.service_img');
    expect(staff).not.toContain('var.admin_img');
    expect(staff).toContain('tag = "hydraos-staff"');
  });

  it('renders each template of the app task, except the zone Redis key, and one more', () => {
    const appAll = templatesOf(groupBody(job(), 'app'));
    expect(appAll).toContain(APP_ONLY_TEMPLATE);
    const app = appAll.filter((name) => name !== APP_ONLY_TEMPLATE);
    expect(app.length).toBeGreaterThan(0);
    expect(templatesOf(groupBody(job(), 'staff'))).toEqual([...app, 'staff.env.tpl'].sort());
    const destinations = destinationsOf(groupBody(job(), 'app')).filter(
      (destination) => destination !== APP_ONLY_DESTINATION,
    );
    expect(destinations.length).toBeGreaterThan(app.length);
    expect(destinationsOf(groupBody(job(), 'staff'))).toEqual([...destinations, 'secrets/staff.env'].sort());
  });

  it('renders no zone setup template in the staff task', () => {
    const staff = groupBody(job(), 'staff');
    expect(staff).not.toContain('zone-redis.env');
    expect(staff).not.toContain('zone-setup.env');
  });

  it('runs the task of the app group, but for its resources, its log tag and the staff template', () => {
    const app = taskBody('app');
    expect(app).toContain('image      = var.service_img');
    expect(app).toContain(`${ZONE_REDIS_TEMPLATE}\n\n`);
    const expected = app
      .replace(`${ZONE_REDIS_TEMPLATE}\n\n`, '')
      .replace(/var\.resources\.app\./g, 'var.resources.staff.')
      .replace('tag = "boss"', 'tag = "hydraos-staff"');
    expect(taskBody('staff')).toBe(`${expected}\n\n${STAFF_TEMPLATE}`);
  });

  it('renders staff.env.tpl in the staff task only', () => {
    expect(groupBody(job(), 'app')).not.toContain('staff.env.tpl');
    expect(groupBody(job(), 'admin')).not.toContain('staff.env.tpl');
    expect(readTemplate('instance.hcl')).not.toContain('staff.env.tpl');
    expect(readTemplate('instance.hcl')).not.toContain('group "staff"');
  });

  it('sets no key in staff.env.tpl that another template of the staff task sets', () => {
    const staffKeys = envTemplateKeys(readTemplate('staff.env.tpl'));
    const others = templatesOf(groupBody(job(), 'staff')).filter((name) => name !== 'staff.env.tpl');
    expect(others.length).toBeGreaterThan(0);
    for (const name of others) {
      for (const key of envTemplateKeys(readTemplate(name))) {
        expect(staffKeys.has(key), `${key} of ${name}`).toBe(false);
      }
    }
  });

  it('routes the staff hostname to the staff group only', () => {
    const staff = groupBody(job(), 'staff');
    expect(staff).toContain('name         = "hydraos-staff"');
    expect(staff).toContain('"traefik.http.routers.hydraos-staff.rule=Host(`${local.staff_hostname}`)",');
    expect(groupBody(job(), 'app')).not.toContain('hydraos-staff');
    expect(groupBody(job(), 'admin')).not.toContain('hydraos-staff');
  });

  it('checks a staff allocation as the app group checks its own, with a restart rule on liveness only', () => {
    const staff = checksOf(groupBody(job(), 'staff'));
    expect(staff).toEqual(checksOf(groupBody(job(), 'app')));
    expect(staff.map((check) => /name\s+= "(\w+)"/.exec(check)?.[1])).toEqual(['liveness', 'readiness']);
    expect(staff[0]).toMatch(/check_restart \{\nlimit = 5\ngrace = "300s"\n\}/);
    expect(staff[1]).not.toContain('check_restart');
  });
});
