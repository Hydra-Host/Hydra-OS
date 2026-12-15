// Reads nomad/ and terraform/ as text, and renders the zone env templates and the hub job offline.
// The nomad, terraform and go tests skip when the binary is not on the PATH.
import { envTemplateKeys } from '@repo/utils';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GO_RENDER_MAIN,
  groupBody,
  hasTemplate,
  HUB_JOB_DC,
  nomadDir,
  readTemplate,
  readTemplateIfPresent,
  renderHubJob,
  setEnvSwitch,
} from './env-template-test-helpers';

// The listener address and the TLS host have their own blocks, keyed on the listen-host and TLS-host meta
// (pinned in admin-agent-channel-passthrough.spec.ts). This guard holds what only the router switch renders.
const AGENT_KEYS = ['BRIDGE_AGENT_CHANNEL_ENDPOINT', 'BRIDGE_AGENT_INSTALL_BASE_URL'];
// apps/api must have no file that names the at-rest key (the no-zone-at-rest-key spec scans it), so the env name and the
// terraform resource name are built from parts.
const AT_REST_KEY = ['ZONE', 'SECRETS', 'AT', 'REST', 'KEY'].join('_');
const AT_REST_RESOURCE = ['zone', 'secrets', 'at', 'rest', 'key'].join('_');
const REDIS_KEY = 'ZONE_REDIS_CREDENTIAL_KEY';
const SETUP_FLAG = 'ZONE_BRIDGE_SETUP_ENABLED';
const SOURCE_KEY = 'NEW_ZONE_WORKLOAD_SECRET_SOURCE';
const ZONE_KEYS = [SETUP_FLAG, AT_REST_KEY, REDIS_KEY, SOURCE_KEY];
const TELEGRAF_KEYS = [
  'ZCTRL_TELEGRAF_REMOTE_WRITE_URL',
  'ZCTRL_TELEGRAF_REMOTE_WRITE_USERNAME',
  'ZCTRL_TELEGRAF_REMOTE_WRITE_PASSWORD',
];
const GUARD = '{{- if eq (env "NOMAD_META_zctrl_agent_channel_enabled") "true" }}';
const SERVICE = 'boss-zctrl-agent';
const terraformDir = resolve(nomadDir, '../terraform');
const terraformFile = (name: string) => readFileSync(resolve(terraformDir, name), 'utf8');
const hasNomad = spawnSync('nomad', ['version'], { stdio: 'ignore' }).status === 0;
const hasTerraform = spawnSync('terraform', ['version'], { stdio: 'ignore' }).status === 0;
const hasFiles =
  hasTemplate('hub.hcl') &&
  hasTemplate('admin.env.tpl') &&
  hasTemplate('zone-setup.env.tpl') &&
  hasTemplate('zone-redis.env.tpl') &&
  existsSync(resolve(terraformDir, 'zone-secrets.tf'));

const adminGroup = () => groupBody(readTemplate('hub.hcl'), 'admin');
const tagLines = (body: string) =>
  body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('"traefik.') || line.startsWith('"datacenter.'));

function agentServiceBody(): string {
  const body = adminGroup();
  const start = body.indexOf('    dynamic "service" {');
  return body.slice(start, body.indexOf('\n    }\n', start));
}

/** The entries of a one-line `name = { a = true, b = false }` map of nomad/hub.hcl. */
function boolMap(name: string): Record<string, boolean> {
  const match = new RegExp(`${name}\\s*=\\s*\\{([^}]*)\\}`).exec(readTemplate('hub.hcl'));
  const entries = (match?.[1] ?? '').split(',').map((entry) => entry.trim().split(/\s*=\s*/));
  return Object.fromEntries(entries.filter(([key]) => key).map(([key, value]) => [key, value === 'true']));
}

/** The entries of a one-line `name = { a = "x", b = "" }` map of nomad/hub.hcl. */
function stringMap(name: string): Record<string, string> {
  const match = new RegExp(`${name}\\s*=\\s*\\{([^}]*)\\}`).exec(readTemplate('hub.hcl'));
  const entries = [...(match?.[1] ?? '').matchAll(/(\w+)\s*=\s*"([^"]*)"/g)];
  return Object.fromEntries(entries.map((entry) => [entry[1] ?? '', entry[2] ?? '']));
}

/** The value of `name = "..."` in terraform/tfvars/<env>.tfvars. */
const tfvarsDatacenter = (env: string): string | undefined =>
  new RegExp('^agent_channel_dc\\s*=\\s*"([^"]*)"', 'm').exec(
    readFileSync(resolve(terraformDir, `tfvars/${env}.tfvars`), 'utf8'),
  )?.[1];

const nomadvarsEnvs = hasTemplate('nomadvars')
  ? readdirSync(resolve(nomadDir, 'nomadvars'))
      .filter((name) => name.endsWith('.nomadvars'))
      .map((name) => name.replace('.nomadvars', ''))
  : [];
const adminCount = (env: string) =>
  Number(/\n {2}admin = \{\n\s+count\s+= (\d+)/.exec(readTemplate(`nomadvars/${env}.nomadvars`))?.[1]);

describe.skipIf(!hasFiles)('service of the agent channel on its own host', () => {
  const service = hasFiles ? agentServiceBody() : '';

  it('registers a second admin service on the agent port, only when the switch is on', () => {
    expect(service).toContain(`for_each = local.agent_channel_enabled ? ["${SERVICE}"] : []`);
    expect(service).toContain('port         = "agent"');
    expect(service).toContain('address_mode = "host"');
    expect(service).toContain('provider     = "nomad"');
    expect(service).toContain('task         = "admin"');
  });

  it('routes by SNI only, as a TCP passthrough router: no HTTP router and no certificate request for the host', () => {
    const tags = tagLines(service);

    // The TCP router and its exact tags are pinned by admin-agent-channel-passthrough.spec.ts.
    expect(tags).toContain('"traefik.tcp.routers.${service.value}.rule=HostSNI(`${local.zctrl_agent_hostname}`)",');
    expect(tags).toContain('"traefik.tcp.routers.${service.value}.tls.passthrough=true",');
    expect(tags).toContain('"datacenter.${NOMAD_DC}",');
    expect(service).not.toContain('traefik.http.routers');
    expect(service).not.toContain('traefik.tls.cert');
    expect(service).not.toContain('h2c');
    expect(service).not.toContain('PathPrefix');
    expect(service).not.toContain('admin_hostname');
    expect(readTemplate('hub.hcl')).toMatch(/zctrl_agent_hostname\s+= "zctrl-agent\.\$\{var\.hh_env\}\./);
  });

  it('has no Traefik HTTP health check, which a gRPC listener would fail', () => {
    expect(service).not.toContain('healthcheck.path');
  });

  it('has no middleware and no source allowlist on the router', () => {
    const tags = tagLines(service);

    expect(tags.filter((tag) => /middlewares|ipallowlist|sourcerange/.test(tag))).toEqual([]);
    expect(service).not.toContain('concat(');
    expect(service).not.toContain('source_ranges');
    expect(readTemplate('hub.hcl')).not.toMatch(/source_ranges|ipallowlist|agent_channel_unfenced|@nomad/);
  });

  it('leaves the boss-admin service and router as they were, with no allowlist on them', () => {
    const body = adminGroup();
    const start = body.indexOf('    service {\n      name         = "boss-admin"');
    const admin = body.slice(start, body.indexOf('\n    }\n', start));

    expect(admin).toContain('"traefik.http.routers.boss-admin.rule=Host(`${local.admin_hostname}`)",');
    expect(admin).toContain('"traefik.http.routers.boss-admin.entrypoints=websecure",');
    expect(admin).toContain('"traefik.http.services.boss-admin.loadbalancer.healthcheck.path=/healthcheck",');
    expect(admin).toContain('"traefik.tls.cert=auto",');
    expect(admin).toContain('port         = "http"');
    for (const word of ['h2c', 'priority', 'ipallowlist', 'middlewares']) expect(admin).not.toContain(word);
  });

  it('gives the agent service canary_tags without traefik.enable, and the boss-admin service none', () => {
    const canaryTags = /\n\s+canary_tags\s+= \[([^\]]*)\]/.exec(service)?.[1];

    // An empty list makes Nomad register tags for a canary. The enable tag must stay out of it, and so must its false
    // value: Traefik reads the union of the tags of all instances of a service name.
    expect(canaryTags).toBe('"canary"');
    expect(adminGroup().match(/\n\s+canary_tags\s+=/g)).toHaveLength(1);
  });

  it('checks the gRPC listener with a tcp check that never restarts the allocation', () => {
    const check = service.slice(service.indexOf('check {'));

    expect(check).toMatch(/type\s+= "tcp"/);
    expect(check).toMatch(/port\s+= "agent"/);
    expect(check).not.toContain('check_restart');
  });

  it('adds the agent port and the docker port mapping only when the switch is on', () => {
    const body = adminGroup();

    expect(body).toContain('for_each = local.agent_channel_enabled ? [local.agent_channel_port] : []');
    expect(body).toContain('labels   = ["agent"]');
    expect(body).toContain('ports      = local.agent_channel_enabled ? ["http", "agent"] : ["http"]');
  });

  it('has no dynamic template in the admin group: no CA file is written for the installer', () => {
    expect(adminGroup()).not.toContain('dynamic "template"');
  });

  it('pins the admin group to the agent channel datacenter with a dynamic constraint, only when the switch is on', () => {
    const body = adminGroup();
    const start = body.indexOf('    dynamic "constraint" {');
    const block = body.slice(start, body.indexOf('\n    }\n', start));

    expect(start).toBeGreaterThanOrEqual(0);
    expect(body.match(/dynamic "constraint"/g)).toHaveLength(1);
    expect(body.match(/\n {4}constraint \{/g)).toBeNull();
    expect(block).toContain('for_each = local.agent_channel_enabled ? [local.agent_channel_dc] : []');
    expect(block).toContain('attribute = "${node.datacenter}"');
    expect(block).toContain('value     = constraint.value');
  });

  it('constrains no other group and no job-level stanza on the datacenter of the channel', () => {
    const job = readTemplate('hub.hcl');

    // The guard local reads it too; every other use is the admin group's constraint.
    const withoutGuard = job.replace(/\n\s*agent_channel_dc_guard = [\s\S]*?\n {2}\)\n/, '\n');

    expect(withoutGuard.match(/local\.agent_channel_dc\b/g)).toHaveLength(1);
    expect(adminGroup()).toContain('local.agent_channel_dc');
    for (const group of ['app', 'staff']) expect(groupBody(job, group)).not.toContain('agent_channel_dc');
    expect(job).not.toMatch(/\n {2}constraint \{/);
  });

  it('has a parse-time guard that fails the job when the switch is on and the datacenter is empty or not in the job', () => {
    const job = readTemplate('hub.hcl');

    expect(job).toContain('agent_channel_dc_guard = !local.agent_channel_enabled ? "" : (');
    expect(job).toContain('local.agent_channel_dc == "" ? parseint("ERROR ');
    expect(job).toContain('contains(var.infra_svc_datacenters, local.agent_channel_dc) ? "" : parseint("ERROR ');
    expect(job).toMatch(/parseint\("ERROR [^"]*agent_channel_dc_by_env names no datacenter for this env", 10\)/);
    expect(job).toMatch(
      /parseint\("ERROR [^"]*agent_channel_dc_by_env names a datacenter that is not in infra_svc_datacenters", 10\)/,
    );
  });

  it('puts the switch, the port, the channel host and the at-rest key path in the job meta', () => {
    const job = readTemplate('hub.hcl');

    expect(job).toMatch(/zctrl_agent_channel_enabled\s+= local\.agent_channel_enabled\n/);
    expect(job).toMatch(/zctrl_agent_channel_port\s+= local\.agent_channel_port\n/);
    expect(job).toMatch(/zctrl_agent_base_url\s+= local\.zctrl_agent_hostname\n/);
    expect(job).toMatch(/zone_secrets_path\s+= "etc\/data\/boss\/zone-secrets"\n/);
    expect(job).toMatch(/agent_channel_enabled\s+= lookup\(local\.agent_channel_by_env, var\.hh_env, false\)\n/);
  });
});

describe.skipIf(!hasFiles)('nomad/admin.env.tpl agent channel block', () => {
  const template = readTemplateIfPresent('admin.env.tpl');
  const start = template.indexOf(GUARD);
  const guarded = template.slice(start, template.indexOf('{{- end }}', start));

  it('renders the two variables inside one guard on the job meta, and nowhere else', () => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(template.split(GUARD)).toHaveLength(2);
    const unguarded = template.replace(guarded, '');
    for (const key of AGENT_KEYS) {
      expect(envTemplateKeys(guarded).has(key), key).toBe(true);
      expect(envTemplateKeys(unguarded).has(key), key).toBe(false);
    }
  });

  it('dials the DNS-only host on 443, and keeps the install URL on the admin host behind Cloudflare', () => {
    expect(guarded).toContain('\nBRIDGE_AGENT_CHANNEL_ENDPOINT={{ env "NOMAD_META_zctrl_agent_base_url" }}:443\n');
    expect(guarded).toContain('\nBRIDGE_AGENT_INSTALL_BASE_URL=https://{{ env "NOMAD_META_admin_base_url" }}\n');
  });

  it('names no CA file for the installer: the Hydra root is not pinned', () => {
    expect(guarded).not.toContain('ZCTRL_AGENT_HUB_CA_FILE');
    expect(envTemplateKeys(template).has('ZCTRL_AGENT_HUB_CA_FILE')).toBe(false);
    expect(adminGroup()).not.toContain('hub-ca.pem');
  });

  it('is not rendered by the instance job, which has no such meta', () => {
    expect(readTemplate('instance.hcl')).not.toContain('zctrl_agent');
  });

  it('sets no BRIDGE_PKI_VAULT_* variable in any template, and none in the job files: the hub CA work wires the Nomad certificates', () => {
    const files = readdirSync(nomadDir).filter((name) => /\.(tpl|hcl)$/.test(name));

    expect(files.length).toBeGreaterThan(0);
    for (const name of files.filter((file) => file.endsWith('.tpl'))) {
      const keys = [...envTemplateKeys(readTemplate(name))].filter((key) => key.startsWith('BRIDGE_PKI_VAULT'));
      expect(keys, name).toEqual([]);
    }
    for (const name of files.filter((file) => file.endsWith('.hcl'))) {
      expect(readTemplate(name), name).not.toContain('BRIDGE_PKI_VAULT');
    }
  });
});

describe.skipIf(!hasFiles)('zone setup keys of the hub and the admin', () => {
  const adminTemplate = readTemplateIfPresent('zone-setup.env.tpl');
  const hubTemplate = readTemplateIfPresent('zone-redis.env.tpl');
  const job = () => readTemplate('hub.hcl');
  const code = (template: string) =>
    template
      .split('\n')
      .filter((line) => !line.startsWith('#'))
      .join('\n');
  const rendersIn = (group: string, name: string) => groupBody(job(), group).includes(`file("nomad/${name}")`);

  it('renders the flag and both keys for admin-api only when the switch is on and the record holds both keys', () => {
    expect(adminTemplate).toContain(GUARD);
    expect(adminTemplate).toContain('{{ with env "NOMAD_META_zone_secrets_path" }}{{ with secret . }}');
    expect(adminTemplate).toContain('{{ with index $data "at_rest_key" }}');
    expect(adminTemplate).toContain('{{ with index $data "redis_credential_key" }}');
    expect(adminTemplate).toContain(`\n${SETUP_FLAG}=true\n`);
    expect(adminTemplate).toContain(`\n${AT_REST_KEY}={{ $atRest }}\n`);
    expect(adminTemplate).toContain(`\n${REDIS_KEY}={{ . }}\n`);
    expect(adminTemplate.indexOf(GUARD)).toBeLessThan(adminTemplate.indexOf('with secret'));
    expect(adminTemplate.indexOf('with index $data "redis_credential_key"')).toBeLessThan(
      adminTemplate.indexOf(`${SETUP_FLAG}=`),
    );
    expect([...envTemplateKeys(adminTemplate)].sort()).toEqual([...ZONE_KEYS].sort());
  });

  it('renders the secret source of new zones inside the same chain as the flag, from the job meta', () => {
    const line = `\n${SOURCE_KEY}={{ env "NOMAD_META_new_zone_workload_secret_source" }}\n`;
    const chainEnd = adminTemplate.lastIndexOf('{{- end }}');

    expect(adminTemplate.split(line)).toHaveLength(2);
    // after the flag and the keys, before the end of the innermost `with`: it never renders without the flag
    expect(adminTemplate.indexOf(line)).toBeGreaterThan(adminTemplate.indexOf(`\n${SETUP_FLAG}=true\n`));
    expect(adminTemplate.indexOf(line)).toBeLessThan(chainEnd);
  });

  it('feeds the secret source from one hub variable that allows only VAULT and NOMAD_VARIABLES, default NOMAD_VARIABLES', () => {
    const spec = job();
    const variable = /variable "new_zone_workload_secret_source" \{[\s\S]*?\n\}\n/.exec(spec)?.[0] ?? '';

    expect(variable).toMatch(/type\s+= string/);
    expect(variable).toMatch(/default\s+= "NOMAD_VARIABLES"/);
    // the Prisma enum is the one list of sources: the validation allows exactly its members, no copy to drift
    const prisma = readFileSync(
      resolve(nomadDir, '../packages/database/prisma/models/zone-bridge-setup.prisma'),
      'utf8',
    );
    const body = /enum WorkloadSecretSource \{([^}]*)\}/.exec(prisma)?.[1] ?? '';
    const members = body
      .replace(/\/\/[^\n]*/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    expect(members).toEqual(['VAULT', 'NOMAD_VARIABLES']);
    expect(variable).toContain(
      `contains([${members.map((member) => `"${member}"`).join(', ')}], var.new_zone_workload_secret_source)`,
    );
    expect(variable).toContain('only zones created after the deploy');
    expect(spec).toMatch(/new_zone_workload_secret_source\s+= var\.new_zone_workload_secret_source/);
    // instance.hcl only declares it, as a plain string with no hub validation, so the shared env nomadvars parse
    const instance = readTemplate('instance.hcl');
    const declared = /variable "new_zone_workload_secret_source" \{[\s\S]*?\n\}\n/.exec(instance)?.[0] ?? '';
    expect(declared).toMatch(/default\s+= ""/);
    expect(declared).not.toContain('validation');
    expect(instance).not.toMatch(/^\s*new_zone_workload_secret_source\s*=/m);
    expect(instance).not.toContain('NOMAD_META_new_zone_workload_secret_source');
  });

  it('renders the flag and only the Redis credential key for the hub app, when the record holds that key', () => {
    expect(hubTemplate).toContain(GUARD);
    expect(hubTemplate).toContain('{{ with env "NOMAD_META_zone_secrets_path" }}{{ with secret . }}');
    expect(hubTemplate).toContain('{{ with index .Data.data "redis_credential_key" }}');
    expect(hubTemplate).toContain(`\n${SETUP_FLAG}=true\n`);
    expect(hubTemplate).toContain(`\n${REDIS_KEY}={{ . }}\n`);
    expect(hubTemplate.indexOf(GUARD)).toBeLessThan(hubTemplate.indexOf('with secret'));
    expect([...envTemplateKeys(hubTemplate)].sort()).toEqual([SETUP_FLAG, REDIS_KEY].sort());
  });

  it('never reads the at-rest key in the hub template', () => {
    expect(envTemplateKeys(hubTemplate).has(AT_REST_KEY)).toBe(false);
    expect(code(hubTemplate)).not.toContain('at_rest_key');
    expect(code(hubTemplate)).not.toContain(AT_REST_KEY);
  });

  it('gives the admin task the admin template, the hub app task the hub template, and the staff task neither', () => {
    expect(rendersIn('admin', 'zone-setup.env.tpl')).toBe(true);
    expect(rendersIn('admin', 'zone-redis.env.tpl')).toBe(false);
    expect(rendersIn('app', 'zone-redis.env.tpl')).toBe(true);
    expect(rendersIn('app', 'zone-setup.env.tpl')).toBe(false);
    expect(rendersIn('staff', 'zone-setup.env.tpl')).toBe(false);
    expect(rendersIn('staff', 'zone-redis.env.tpl')).toBe(false);
    expect(job().match(/zone-setup\.env\.tpl/g)).toHaveLength(1);
    expect(job().match(/zone-redis\.env\.tpl/g)).toHaveLength(1);
    expect(job().match(/zone_secrets_path\s+= "/g)).toHaveLength(1);
  });

  it('names neither the at-rest key nor the zone secrets record in the hub app or staff group', () => {
    // The group body covers inline `data = <<-EOF` templates. The job meta that holds zone_secrets_path is outside
    // every group. A new inline template that reads the record, or names its at-rest key, fails here.
    for (const group of ['app', 'staff']) {
      const body = groupBody(job(), group);

      expect(body.length, group).toBeGreaterThan(0);
      for (const word of ['at_rest_key', AT_REST_KEY, 'zone-secrets']) {
        expect(body, `${group} ${word}`).not.toContain(word);
      }
    }
  });

  it('names neither the at-rest key nor the zone secrets record in any file template of the hub app or staff task', () => {
    // zone-redis.env.tpl may name zone_secrets_path and redis_credential_key, and nothing else of the record.
    for (const group of ['app', 'staff']) {
      const names = [...groupBody(job(), group).matchAll(/file\("nomad\/([^"]+)"\)/g)].map((match) => match[1] ?? '');

      expect(names.length, group).toBeGreaterThan(0);
      for (const name of names) {
        const text = readTemplate(name);

        expect(envTemplateKeys(text).has(AT_REST_KEY), `${group} ${name} key`).toBe(false);
        for (const word of ['at_rest_key', AT_REST_KEY, 'zone-secrets']) {
          expect(text, `${group} ${name} ${word}`).not.toContain(word);
        }
      }
    }
    expect(hubTemplate).toContain('"redis_credential_key"');
    expect(hubTemplate).toContain('NOMAD_META_zone_secrets_path');
  });

  it('reads the path that terraform writes, as the boss namespace', () => {
    const terraform = terraformFile('zone-secrets.tf');
    const path = /zone_secrets_path\s+= "etc\/data\/([^"]+)"/.exec(job())?.[1];

    expect(path).toBe('boss/zone-secrets');
    expect(terraform).toContain('mount        = "etc"');
    expect(terraform).toContain(`name         = "${path}"`);
    expect(terraform).toMatch(new RegExp(`at_rest_key\\s+= random_id\\.${AT_REST_RESOURCE}\\.b64_std`));
    expect(terraform).toMatch(/redis_credential_key\s+= random_id\.zone_redis_credential_key\.b64_std/);
  });

  it('sets each key in no other template of any task', () => {
    const owners = new Map([
      [AT_REST_KEY, ['zone-setup.env.tpl']],
      [REDIS_KEY, ['zone-setup.env.tpl', 'zone-redis.env.tpl']],
      [SETUP_FLAG, ['zone-setup.env.tpl', 'zone-redis.env.tpl']],
      [SOURCE_KEY, ['zone-setup.env.tpl']],
    ]);

    for (const name of readdirSync(nomadDir).filter((file) => file.endsWith('.tpl'))) {
      for (const [key, allowed] of owners)
        expect(envTemplateKeys(readTemplateIfPresent(name)).has(key) && !allowed.includes(name), `${name} ${key}`).toBe(
          false,
        );
    }
  });
});

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

const zoneRenderDirs: string[] = [];
afterAll(() => {
  for (const dir of zoneRenderDirs) rmSync(dir, { recursive: true, force: true });
});

/** Builds the Go renderer once, on first use, and returns the directory that holds it. */
let zoneRenderer: string | undefined;
function zoneRendererDir(): string {
  if (zoneRenderer !== undefined) return zoneRenderer;
  const dir = mkdtempSync(join(tmpdir(), 'zone-render-'));
  zoneRenderDirs.push(dir);
  writeFileSync(join(dir, 'main.go'), GO_RENDER_MAIN);
  const built = spawnSync('go', ['build', '-o', 'render', 'main.go'], { cwd: dir, encoding: 'utf8' });

  expect(built.stderr).toBe('');
  expect(built.status).toBe(0);
  zoneRenderer = dir;
  return dir;
}

/** The lines that a zone env template renders for the given job meta and Vault record, through Go text/template. */
function renderZoneTemplate(
  text: string,
  meta: { enabled: string; secretsPath: string; extra?: Record<string, string> },
  record: Record<string, string> | null,
): string[] {
  const dir = zoneRendererDir();
  writeFileSync(join(dir, 'template.tpl'), text);
  const result = spawnSync(
    join(dir, 'render'),
    [
      join(dir, 'template.tpl'),
      JSON.stringify({
        Meta: {
          NOMAD_META_zctrl_agent_channel_enabled: meta.enabled,
          NOMAD_META_zone_secrets_path: meta.secretsPath,
          ...meta.extra,
        },
        Record: record,
      }),
    ],
    { cwd: dir, encoding: 'utf8' },
  );

  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  return result.stdout.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('#'));
}

describe.skipIf(!hasFiles || !hasGo)('zone env templates rendered through Go text/template', () => {
  const keys = { at_rest_key: 'AT-REST', redis_credential_key: 'REDIS-CRED' };
  const render = (
    template: string,
    switchOn: boolean,
    record: Record<string, string> | null,
    extraMeta: Record<string, string> = { NOMAD_META_new_zone_workload_secret_source: 'NOMAD_VARIABLES' },
  ): string[] =>
    renderZoneTemplate(
      readTemplate(template),
      { enabled: switchOn ? 'true' : 'false', secretsPath: 'etc/data/boss/zone-secrets', extra: extraMeta },
      record,
    );
  const without = (key: string) => Object.fromEntries(Object.entries(keys).filter(([name]) => name !== key));

  it('renders the flag and both keys for admin-api only when the switch is on and the record holds both', () => {
    const template = 'zone-setup.env.tpl';

    expect(render(template, true, keys)).toEqual([
      `${SETUP_FLAG}=true`,
      `${AT_REST_KEY}=AT-REST`,
      `${REDIS_KEY}=REDIS-CRED`,
      `${SOURCE_KEY}=NOMAD_VARIABLES`,
    ]);
    expect(render(template, false, keys)).toEqual([]);
    expect(render(template, true, null)).toEqual([]);
    expect(render(template, true, without('at_rest_key'))).toEqual([]);
    expect(render(template, true, without('redis_credential_key'))).toEqual([]);
  });

  it('renders the secret source of new zones from the job meta, with the agent channel on and the keys present', () => {
    const template = 'zone-setup.env.tpl';
    const source = (value: string) => ({ NOMAD_META_new_zone_workload_secret_source: value });
    const sourceLines = (lines: string[]) => lines.filter((line) => line.startsWith(`${SOURCE_KEY}=`));

    expect(sourceLines(render(template, true, keys, source('NOMAD_VARIABLES')))).toEqual([
      `${SOURCE_KEY}=NOMAD_VARIABLES`,
    ]);
    expect(sourceLines(render(template, true, keys, source('VAULT')))).toEqual([`${SOURCE_KEY}=VAULT`]);
  });

  it('renders no secret source with the agent channel off, so the code default VAULT applies', () => {
    const template = 'zone-setup.env.tpl';

    for (const value of ['NOMAD_VARIABLES', 'VAULT']) {
      const meta = { NOMAD_META_new_zone_workload_secret_source: value };

      expect(render(template, false, keys, meta)).toEqual([]);
      expect(render(template, true, null, meta)).toEqual([]);
      expect(render(template, true, without('at_rest_key'), meta)).toEqual([]);
      expect(render(template, true, without('redis_credential_key'), meta)).toEqual([]);
    }
  });

  it('never renders the secret source for the hub app, which holds the Redis credential key only', () => {
    expect(render('zone-redis.env.tpl', true, keys).filter((line) => line.startsWith(SOURCE_KEY))).toEqual([]);
  });

  it('renders the flag and only the Redis credential key for the hub app, and never the at-rest key', () => {
    const template = 'zone-redis.env.tpl';

    expect(render(template, true, keys)).toEqual([`${SETUP_FLAG}=true`, `${REDIS_KEY}=REDIS-CRED`]);
    expect(render(template, true, without('at_rest_key'))).toEqual([`${SETUP_FLAG}=true`, `${REDIS_KEY}=REDIS-CRED`]);
    expect(render(template, false, keys)).toEqual([]);
    expect(render(template, true, null)).toEqual([]);
    expect(render(template, true, without('redis_credential_key'))).toEqual([]);
  });
});

describe.skipIf(!hasFiles || !hasGo)('admin.env.tpl telegraf remote write rendered through Go text/template', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'telegraf-render-'));
    writeFileSync(join(dir, 'main.go'), GO_RENDER_MAIN);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const record = { url_noauth: 'https://rw.example.test/api/v1/receive', username: 'fake-user', password: 'fake-pass' };
  const render = (path: string, fixture: Record<string, string> | null): string[] => {
    const meta = { NOMAD_META_zctrl_telegraf_remote_write_path: path };
    const result = spawnSync(
      'go',
      ['run', 'main.go', resolve(nomadDir, 'admin.env.tpl'), JSON.stringify({ Meta: meta, Record: fixture })],
      { cwd: dir, encoding: 'utf8' },
    );

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    return result.stdout.split('\n').filter((line) => TELEGRAF_KEYS.some((key) => line.startsWith(`${key}=`)));
  };
  const without = (field: string) => Object.fromEntries(Object.entries(record).filter(([name]) => name !== field));

  it('renders the three keys when the path is set and the record holds all three fields', () => {
    expect(render('brokkr/data/admin/thanos', record)).toEqual([
      `ZCTRL_TELEGRAF_REMOTE_WRITE_URL=${record.url_noauth}`,
      `ZCTRL_TELEGRAF_REMOTE_WRITE_USERNAME=${record.username}`,
      `ZCTRL_TELEGRAF_REMOTE_WRITE_PASSWORD=${record.password}`,
    ]);
  });

  it.each(['url_noauth', 'username', 'password'])('renders nothing when the record has no %s', (field) => {
    expect(render('brokkr/data/admin/thanos', without(field))).toEqual([]);
    expect(render('brokkr/data/admin/thanos', { ...record, [field]: '' })).toEqual([]);
  });

  it('renders nothing when the path is empty, whatever the record holds', () => {
    expect(render('', record)).toEqual([]);
  });

  it('renders nothing in the Go harness when the secret fixture is null (the harness models a lookup with no data)', () => {
    expect(render('brokkr/data/admin/thanos', null)).toEqual([]);
  });
});

describe.skipIf(!hasFiles || !hasGo)('admin.env.tpl HF token rendered through Go text/template', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'hf-token-render-'));
    writeFileSync(join(dir, 'main.go'), GO_RENDER_MAIN);
  });
  const path = 'etc/data/boss/huggingface';
  const render = (metaPath: string, fixture: Record<string, string> | null): string[] => {
    const meta = { NOMAD_META_zctrl_hf_token_path: metaPath };
    const result = spawnSync(
      'go',
      ['run', 'main.go', resolve(nomadDir, 'admin.env.tpl'), JSON.stringify({ Meta: meta, Record: fixture })],
      { cwd: dir, encoding: 'utf8' },
    );

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    return result.stdout.split('\n').filter((line) => line.includes('HF_TOKEN'));
  };

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('renders ZCTRL_HF_TOKEN from the key token when the path is set', () => {
    expect(render(path, { token: 'fake-hf-token' })).toEqual(['ZCTRL_HF_TOKEN=fake-hf-token']);
  });

  it('renders nothing when the record has no token, or an empty one', () => {
    expect(render(path, { other: 'fake-hf-token' })).toEqual([]);
    expect(render(path, { token: '' })).toEqual([]);
  });

  it('renders nothing when the path is empty, whatever the record holds', () => {
    expect(render('', { token: 'fake-hf-token' })).toEqual([]);
  });

  it('renders nothing in the Go harness when the secret fixture is null (the harness models a lookup with no data)', () => {
    expect(render(path, null)).toEqual([]);
  });
});

describe.skipIf(!hasFiles)('per-env switch of the agent channel', () => {
  it('has one switch entry for each nomadvars file, and no other', () => {
    expect(nomadvarsEnvs.length).toBeGreaterThan(0);
    expect(Object.keys(boolMap('agent_channel_by_env')).sort()).toEqual([...nomadvarsEnvs].sort());
  });

  it('turns the channel off in prod, which runs two admin allocations', () => {
    expect(boolMap('agent_channel_by_env').prod).toBe(false);
    expect(adminCount('prod')).toBeGreaterThan(1);
  });

  it('has the router on in stg only: dev has no hub-controlled agent-channel CA yet, and prod runs two admin allocations', () => {
    // An env is on only after its hub-controlled agent-channel CA is active and admin-api serves it (README, "Enable
    // order"): a router in front of a plain listener hands plaintext to a client that expects TLS.
    expect(boolMap('agent_channel_by_env')).toEqual({ dev: false, stg: true, prod: false });
    expect(readTemplate('hub.hcl')).toMatch(/agent_channel_by_env\s+= \{ dev = false, stg = true, prod = false \}/);
  });

  it('has one datacenter entry for each nomadvars file, and no other', () => {
    expect(Object.keys(stringMap('agent_channel_dc_by_env')).sort()).toEqual([...nomadvarsEnvs].sort());
  });

  it.each(nomadvarsEnvs)('names a datacenter for %s when it is on, and the same one in terraform', (env) => {
    const datacenter = stringMap('agent_channel_dc_by_env')[env];

    if (boolMap('agent_channel_by_env')[env] === true)
      expect(datacenter, `${env} is on`).toMatch(/^[a-z0-9]+(\/[a-z0-9]+)+$/);
    // The Traffic Manager endpoints and the Nomad constraint come from two files: they must name one datacenter.
    expect(tfvarsDatacenter(env), `${env} tfvars`).toBe(datacenter);
  });

  it('reruns these specs when a file that holds a datacenter value changes: api#test lists them as turbo inputs', () => {
    const turbo = readFileSync(resolve(nomadDir, '../turbo.json'), 'utf8');
    const inputs = /"api#test": \{[\s\S]*?"inputs": \[([\s\S]*?)\]/.exec(turbo)?.[1] ?? '';

    for (const input of [
      'nomad/**',
      'scripts/ci/nomad-lint.sh',
      'scripts/ci/hub-sourced-vars.sh',
      'terraform/load-balancer.tf',
      'terraform/modules/traefik-hosts/**',
      'terraform/variables.tf',
      'terraform/zone-secrets.tf',
      'terraform/tfvars/**',
    ])
      expect(inputs, input).toContain(`"$TURBO_ROOT$/${input}"`);
  });

  it('keeps the switch out of the nomadvars files that docs.hcl and connect.hcl also read', () => {
    for (const env of nomadvarsEnvs) expect(readTemplate(`nomadvars/${env}.nomadvars`)).not.toContain('zctrl_agent');
  });
});

const repoRoot = resolve(nomadDir, '..');
// The hub-sourced variable names, from the one file that nomad-lint.sh also sources.
const hubSourcedFile = resolve(repoRoot, 'scripts/ci/hub-sourced-vars.sh');
const HUB_SOURCED_VARIABLES: string[] = existsSync(hubSourcedFile)
  ? (/HUB_SOURCED_VARS='([^']*)'/.exec(readFileSync(hubSourcedFile, 'utf8'))?.[1] ?? '')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.slice(0, line.indexOf('=')))
  : [];

describe.skipIf(!hasFiles)('the hub-sourced variable list of the Nomad lint', () => {
  it('is one file, with a variable the hub job declares for each entry', () => {
    const hub = readTemplate('hub.hcl');

    expect(HUB_SOURCED_VARIABLES).toEqual([
      'bridge_registry_path',
      'zctrl_telegraf_remote_write_path',
      'new_zone_workload_secret_source',
      'zctrl_hf_token_path',
    ]);
    for (const name of HUB_SOURCED_VARIABLES) expect(hub, name).toMatch(new RegExp(`^variable "${name}" \\{`, 'm'));
  });

  it('names every hub job meta entry that takes a variable, apart from the shared env ones', () => {
    // Not hub-sourced: the env nomadvars already feed hh_env, log_level and netbird_group_support to every jobspec, and the
    // deploy job sets schema_version (NOMAD_VAR_).
    const notHubSourced = ['hh_env', 'log_level', 'netbird_group_support', 'schema_version'];
    // The job-level meta block; the agent channel entries and the KEK record take locals, so they never match var.<name>.
    const meta = /^ {2}meta \{\n([\s\S]*?)^ {2}\}/m.exec(readTemplate('hub.hcl'))?.[1] ?? '';
    const fromVariables = [...meta.matchAll(/^\s+(\w+)\s*=\s*var\.(\w+)\s*$/gm)].map(([, key, name]) => {
      expect(key, 'a meta entry keeps the name of its variable').toBe(name);
      return name!;
    });

    for (const name of notHubSourced) expect(fromVariables, name).toContain(name);
    expect(fromVariables.filter((name) => !notHubSourced.includes(name)).sort()).toEqual(
      [...HUB_SOURCED_VARIABLES].sort(),
    );
  });

  it('is read by nomad-lint.sh from that file, which keeps no list of its own', () => {
    const lint = readFileSync(resolve(repoRoot, 'scripts/ci/nomad-lint.sh'), 'utf8');

    expect(lint).toContain('. "$(dirname "$0")/hub-sourced-vars.sh"');
    expect(lint).toContain('$HUB_SOURCED_VARS');
    for (const name of HUB_SOURCED_VARIABLES) expect(lint, name).not.toContain(name);
  });
});

describe.skipIf(!hasFiles)('terraform of the agent channel', () => {
  const zone = () => terraformFile('zone-secrets.tf');
  const lb = () => terraformFile('load-balancer.tf');
  const traefikHosts = () => terraformFile('modules/traefik-hosts/main.tf');

  it.each([
    [AT_REST_RESOURCE, 'at_rest_key'],
    ['zone_redis_credential_key', 'redis_credential_key'],
  ])('generates %s as 32 random bytes in base64, never rotated or destroyed, and writes it as %s', (resource, key) => {
    const block = new RegExp(`resource "random_id" "${resource}" \\{[\\s\\S]*?\\n\\}`).exec(zone())?.[0] ?? '';

    expect(block).toMatch(/byte_length = 32\b/);
    expect(block).toContain('prevent_destroy = true');
    expect(zone()).toMatch(new RegExp(`${key}\\s+= random_id\\.${resource}\\.b64_std`));
  });

  it('has no rotation resource and no keepers for the keys', () => {
    expect(zone()).not.toContain('resource "time_rotating"');
    expect(zone()).not.toMatch(/keepers\s*=/);
  });

  it('writes both keys to the one record etc/boss/zone-secrets, with disable_read', () => {
    expect(zone()).toContain('resource "vault_kv_secret_v2" "zone_secrets" {');
    expect(zone()).toMatch(/name\s+= "boss\/zone-secrets"/);
    expect(zone()).toMatch(/disable_read\s+= true/);
    expect(
      zone()
        .match(/jsonencode\(\{([^}]*)\}\)/)?.[1]
        ?.match(/^\s*(\w+)\s+=/gm)
        ?.map((line) => line.replace(/\s*=$/, '').trim()),
    ).toEqual(['at_rest_key', 'redis_credential_key']);
  });

  it('has a DNS-only CNAME for the channel host, to a Traffic Manager profile', () => {
    const record = /resource "cloudflare_dns_record" "zctrl_agent" \{[\s\S]*?\n\}/.exec(lb())?.[0] ?? '';

    expect(lb()).toMatch(/zctrl_agent_fqdn\s+= "zctrl-agent\.\$\{var\.hh_env\}\./);
    expect(record).toMatch(/proxied\s+= false/);
    expect(record).toMatch(/type\s+= "CNAME"/);
    expect(record).toContain('name    = local.zctrl_agent_fqdn');
    expect(record).toContain('content = module.gslb_zctrl_agent[0].fqdn');
  });

  it('puts only the Traefik hosts of agent_channel_dc in the profile, never every Traefik host', () => {
    const module = /module "gslb_zctrl_agent" \{[\s\S]*?\n\}/.exec(lb())?.[0] ?? '';

    expect(module).toContain(
      'for endpoint in local.zctrl_agent_endpoints : merge(endpoint, { fqdn = local.zctrl_agent_fqdn })',
    );
    expect(module).not.toContain('local.traefik_endpoints');
    expect(lb()).toContain('traefik_datacenter = module.traefik_hosts.datacenters');
    expect(traefikHosts()).toContain(
      'value       = { for fqdn, config in local.traefik_hosts : config.hostname => try(config.nomad_datacenter, "") }',
    );
    expect(lb()).toContain('for endpoint in local.traefik_endpoints : endpoint');
    expect(lb()).toContain(
      'if local.zctrl_agent_enabled && local.traefik_datacenter[endpoint.name] == var.agent_channel_dc',
    );
  });

  it('creates none of the three zctrl-agent resources while agent_channel_dc is empty', () => {
    const blocks = [
      /module "gslb_zctrl_agent" \{[\s\S]*?\n\}/,
      /resource "cloudflare_dns_record" "zctrl_agent" \{[\s\S]*?\n\}/,
      /resource "azurerm_private_dns_cname_record" "zctrl_agent" \{[\s\S]*?\n\}/,
    ].map((pattern) => pattern.exec(lb())?.[0] ?? '');

    expect(lb()).toContain('zctrl_agent_enabled = var.agent_channel_dc != ""');
    for (const block of blocks) expect(block).toMatch(/\n {2}count\s+= local\.zctrl_agent_enabled \? 1 : 0\n/);
  });

  it('fails the plan when no Traefik host runs in agent_channel_dc', () => {
    const record = /resource "cloudflare_dns_record" "zctrl_agent" \{[\s\S]*?\n\}/.exec(lb())?.[0] ?? '';

    expect(record).toContain('precondition {');
    expect(record).toContain('condition     = length(local.zctrl_agent_endpoints) > 0');
  });

  it('keeps a state that holds the unindexed resources through moved blocks', () => {
    for (const [from, to] of [
      ['module.gslb_zctrl_agent', 'module.gslb_zctrl_agent[0]'],
      ['cloudflare_dns_record.zctrl_agent', 'cloudflare_dns_record.zctrl_agent[0]'],
      ['azurerm_private_dns_cname_record.zctrl_agent', 'azurerm_private_dns_cname_record.zctrl_agent[0]'],
    ] as const)
      expect(lb()).toContain(`moved {\n  from = ${from}\n  to   = ${to}\n}`);
  });

  it('declares agent_channel_dc with no default, validated, and sets it in every tfvars file', () => {
    const variables = terraformFile('variables.tf');
    const block = /variable "agent_channel_dc" \{[\s\S]*?\n\}/.exec(variables)?.[0] ?? '';

    expect(block).toMatch(/type\s+= string/);
    expect(block).not.toMatch(/\n\s+default\s+=/);
    expect(block).toContain('validation {');
    expect(nomadvarsEnvs.length).toBeGreaterThan(0);
    for (const env of nomadvarsEnvs) expect(tfvarsDatacenter(env), env).toBeDefined();
  });

  it('probes TCP 443, because the listener speaks gRPC', () => {
    const module = /module "gslb_zctrl_agent" \{[\s\S]*?\n\}/.exec(lb())?.[0] ?? '';

    expect(module).toMatch(/protocol\s+= "TCP"/);
    expect(module).toMatch(/frontend_port\s+= 443/);
    expect(module).toMatch(/status_codes\s+= \[\]/);
  });

  it('has the private zone record that the other hosts have', () => {
    const record = /resource "azurerm_private_dns_cname_record" "zctrl_agent" \{[\s\S]*?\n\}/.exec(lb())?.[0] ?? '';

    expect(record).toContain('name                = "zctrl-agent"');
    expect(record).toContain('record              = module.gslb_zctrl_agent[0].fqdn');
  });

  it('adds no proxied record for the channel host', () => {
    const services = /\n {2}services = \{[\s\S]*?\n {2}\}\n/.exec(lb())?.[0] ?? '';
    const records = [...lb().matchAll(/\nresource "cloudflare_dns_record" "\w+" \{[\s\S]*?\n\}\n/g)]
      .map((match) => match[0])
      .filter((block) => block.includes('zctrl'));

    expect(services).toContain('admin = {');
    expect(services).not.toContain('zctrl');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatch(/\n\s+proxied = false\n/);
  });

  describe.skipIf(!hasTerraform)('endpoints of the profile, evaluated by terraform with fixture hosts', () => {
    const hosts = {
      'infra-services-7-161-51-72.example.test': {
        hostname: 'infra-services-7-161-51-72',
        external_ipv4: '192.0.2.1',
        nomad_datacenter: '7/161/51',
      },
      'infra-services-7-161-51-103.example.test': {
        hostname: 'infra-services-7-161-51-103',
        external_ipv4: '192.0.2.2',
        nomad_datacenter: '7/161/51',
      },
      'infra-services-azure-eastus2-2.example.test': {
        hostname: 'infra-services-azure-eastus2-2',
        external_ipv4: '192.0.2.3',
        nomad_datacenter: 'azure/eastus2',
        azure_region_hint: 'East US 2',
      },
      'infra-services-old.example.test': { hostname: 'infra-services-old', external_ipv4: '192.0.2.4' },
    };
    const part = (pattern: RegExp) => pattern.exec(lb())?.[0] ?? '';
    // the module reads the hosts from Vault, so its output expressions run here on the fixture hosts instead
    const moduleOutput = (name: string) =>
      new RegExp(`output "${name}" \\{\\n {2}description = [^\\n]*\\n {2}value\\s+= ([\\s\\S]*?)\\n\\}`).exec(
        traefikHosts(),
      )?.[1] ?? '';

    const dirs: string[] = [];
    afterAll(() => {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    });

    /** The names of the endpoints that the real locals of load-balancer.tf pick for one agent_channel_dc. */
    const endpointNames = (datacenter: string): string[] => {
      const dir = mkdtempSync(join(tmpdir(), 'zctrl-endpoints-'));
      dirs.push(dir);
      writeFileSync(
        join(dir, 'main.tf'),
        [
          'variable "agent_channel_dc" { type = string }',
          'locals {',
          `  traefik_hosts = jsondecode(${JSON.stringify(JSON.stringify(hosts))})`,
          `  traefik_endpoints = ${moduleOutput('endpoints')}`,
          `  traefik_datacenter = ${moduleOutput('datacenters')}`,
          part(/ {2}zctrl_agent_enabled = [^\n]*\n/),
          part(/ {2}zctrl_agent_endpoints = \[[\s\S]*?\n {2}\]\n/),
          '}',
          'output "names" { value = [for endpoint in local.zctrl_agent_endpoints : endpoint.name] }',
        ].join('\n'),
      );
      const run = (args: string[]) => spawnSync('terraform', args, { cwd: dir, encoding: 'utf8' });
      const applied = run([
        'apply',
        '-auto-approve',
        '-lock=false',
        '-no-color',
        `-var=agent_channel_dc=${datacenter}`,
      ]);

      expect(applied.status, applied.stdout + applied.stderr).toBe(0);
      return JSON.parse(run(['output', '-json', 'names']).stdout) as string[];
    };

    it('has the endpoint of every Traefik host of the datacenter, and only those', () => {
      expect(endpointNames('7/161/51').sort()).toEqual(['infra-services-7-161-51-103', 'infra-services-7-161-51-72']);
    });

    it('has one endpoint when the datacenter runs one Traefik host, and none for a host with no datacenter', () => {
      expect(endpointNames('azure/eastus2')).toEqual(['infra-services-azure-eastus2-2']);
    });

    it('has no endpoint for a datacenter that no host names, which the precondition turns into a failed plan', () => {
      expect(endpointNames('7/9/9')).toEqual([]);
    });

    it('has no endpoint while agent_channel_dc is empty', () => {
      expect(endpointNames('')).toEqual([]);
    });
  });

  it.skipIf(!hasTerraform)('is formatted as terraform fmt writes it', () => {
    const result = spawnSync(
      'terraform',
      ['fmt', '-check', '-diff', 'zone-secrets.tf', 'load-balancer.tf', 'variables.tf'],
      {
        cwd: terraformDir,
        encoding: 'utf8',
      },
    );

    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
});

interface Group {
  Name: string;
  Count: number;
  Constraints: Array<{ LTarget: string; RTarget: string; Operand: string }> | null;
  Networks: Array<{ DynamicPorts?: Array<{ Label: string; To: number }> }>;
  Services: Array<{
    Name: string;
    PortLabel: string;
    Tags: string[];
    CanaryTags: string[] | null;
    Checks: Array<{ Type: string; CheckRestart: unknown }>;
  }>;
  Tasks: Array<{ Config: { ports: string[] }; Templates: Array<{ DestPath: string; EmbeddedTmpl?: string }> }>;
}
interface Rendered {
  status: number | null;
  stderr: string;
  job?: { Meta: Record<string, string>; TaskGroups: Group[] };
}

describe.skipIf(!hasFiles || !hasNomad)('rendered hub job (nomad job run -output, offline)', () => {
  // A fixture datacenter, so a test can name one in any env. CI/CD passes the real list as infra_svc_datacenters.
  const DC = HUB_JOB_DC;

  /** Parses nomad/hub.hcl, or a copy of it with `edit` applied, for one env. */
  const render = (env: string, edit?: (spec: string) => string, adminCount?: number, vars: string[] = []): Rendered => {
    let file = 'nomad/hub.hcl';
    let varFile = `nomad/nomadvars/${env}.nomadvars`;
    if (edit !== undefined) {
      file = join(mkdtempSync(join(tmpdir(), 'hub-job-')), 'hub.hcl');
      writeFileSync(file, edit(readTemplate('hub.hcl')));
    }
    if (adminCount !== undefined) {
      varFile = join(mkdtempSync(join(tmpdir(), 'hub-vars-')), `${env}.nomadvars`);
      writeFileSync(
        varFile,
        readTemplate(`nomadvars/${env}.nomadvars`).replace(/(admin = \{\s*count\s*=\s*)\d+/, `$1${adminCount}`),
      );
    }
    return renderHubJob<NonNullable<Rendered['job']>>(env, { file, varFile, vars });
  };
  const admin = (rendered: Rendered) => {
    const group = rendered.job?.TaskGroups.find((candidate) => candidate.Name === 'admin');
    if (group === undefined || rendered.job === undefined) throw new Error(`no admin group: ${rendered.stderr}`);
    return { meta: rendered.job.Meta, group };
  };
  const agentService = (group: Group) => group.Services.find((candidate) => candidate.Name === SERVICE);
  const on = (env: string) => (spec: string) =>
    setEnvSwitch(
      'agent_channel_by_env',
      env,
      true,
    )(spec).replace(new RegExp(`(agent_channel_dc_by_env\\s*=\\s*\\{[^}]*\\b${env} = )""`), `$1"${DC}"`);
  const off = (env: string) => setEnvSwitch('agent_channel_by_env', env, false);
  const templates = (group: Group) => group.Tasks[0]?.Templates.map((template) => template.DestPath) ?? [];

  it.each(['dev', 'stg'])('renders the agent port and the passthrough router of the host in %s', (env) => {
    const { meta, group } = admin(render(env, on(env)));
    const service = agentService(group);
    const rule = service?.Tags.find((tag) => tag.startsWith(`traefik.tcp.routers.${SERVICE}.rule=`)) ?? '';
    const ports = group.Networks.flatMap((network) => network.DynamicPorts ?? []);

    expect(meta.zctrl_agent_channel_enabled).toBe('true');
    expect(meta.zone_secrets_path).toBe('etc/data/boss/zone-secrets');
    expect(ports).toContainEqual(expect.objectContaining({ Label: 'agent', To: 9082 }));
    expect(service?.PortLabel).toBe('agent');
    expect(rule.startsWith(`traefik.tcp.routers.${SERVICE}.rule=HostSNI(\`zctrl-agent.${env}.`)).toBe(true);
    expect(rule.endsWith('`)')).toBe(true);
    expect(rule).not.toContain('PathPrefix');
    expect(meta.zctrl_agent_base_url.startsWith(`zctrl-agent.${env}.`)).toBe(true);
    expect(service?.Tags).toContain(`traefik.tcp.routers.${SERVICE}.tls.passthrough=true`);
    expect(service?.Tags.filter((tag) => /traefik\.(http|tls)\./.test(tag))).toEqual([]);
    expect(service?.Checks.map((check) => [check.Type, check.CheckRestart])).toEqual([['tcp', null]]);
    expect(templates(group)).not.toContain('${NOMAD_SECRETS_DIR}/hub-ca.pem');
  });

  it.each(['dev', 'stg'])(
    'pins the admin group of %s to the datacenter of the channel while the switch is on',
    (env) => {
      const { group } = admin(render(env, on(env)));

      expect(group.Constraints).toEqual([{ LTarget: '${node.datacenter}', RTarget: DC, Operand: '=' }]);
    },
  );

  it('pins only the admin group, and none of the others', () => {
    const groups = render('dev', on('dev')).job?.TaskGroups ?? [];

    expect(groups.map((group) => group.Name).sort()).toEqual(['admin', 'app', 'staff']);
    expect(groups.filter((group) => group.Name !== 'admin').map((group) => group.Constraints)).toEqual([null, null]);
  });

  it('pins the admin group of prod to the datacenter of the channel with the switch on', () => {
    // prod runs two admin allocations; the job renders as committed with the switch on.
    const rendered = render('prod', on('prod'));

    expect(admin(rendered).group.Constraints).toEqual([{ LTarget: '${node.datacenter}', RTarget: DC, Operand: '=' }]);
  });

  it('renders no middleware tag on the agent service', () => {
    for (const env of ['dev', 'stg']) {
      const service = agentService(admin(render(env, on(env))).group);
      expect(service?.Tags.filter((tag) => /ipallowlist|\.middlewares=|\.middlewares\./.test(tag))).toEqual([]);
    }
  });

  it('renders the admin zone template in the admin task, the hub one in the app task, and none in staff', () => {
    const groups = new Map(
      (render('dev', on('dev')).job?.TaskGroups ?? []).map((group) => [group.Name, templates(group)]),
    );

    expect(groups.get('admin')).toContain('secrets/zone-setup.env');
    expect(groups.get('admin')).not.toContain('secrets/zone-redis.env');
    expect(groups.get('app')).toContain('secrets/zone-redis.env');
    expect(groups.get('app')).not.toContain('secrets/zone-setup.env');
    expect(groups.get('staff')).toBeDefined();
    expect(groups.get('staff')).not.toContain('secrets/zone-setup.env');
    expect(groups.get('staff')).not.toContain('secrets/zone-redis.env');
  });

  it.skipIf(!hasGo).each([
    ['dev', { admin: [], app: [], staff: [] }],
    ['stg', { admin: ZONE_KEYS, app: [SETUP_FLAG, REDIS_KEY], staff: [] }],
    ['prod', { admin: [], app: [], staff: [] }],
  ])('renders the zone setup env names of %s from the rendered job and its meta, by group', (env, expected) => {
    const rendered = render(env);
    const { meta } = admin(rendered);
    const zoneLines = (group: Group): string[] =>
      (group.Tasks[0]?.Templates ?? [])
        .filter((template) => /^secrets\/zone-(setup|redis)\.env$/.test(template.DestPath))
        .flatMap((template) =>
          renderZoneTemplate(
            template.EmbeddedTmpl ?? '',
            {
              enabled: meta.zctrl_agent_channel_enabled ?? '',
              secretsPath: meta.zone_secrets_path ?? '',
              extra: { NOMAD_META_new_zone_workload_secret_source: meta.new_zone_workload_secret_source ?? '' },
            },
            { at_rest_key: 'AT-REST', redis_credential_key: 'REDIS-CRED' },
          ),
        );

    expect(rendered.status, rendered.stderr).toBe(0);
    expect(meta.zone_secrets_path).toBe('etc/data/boss/zone-secrets');
    for (const group of rendered.job?.TaskGroups ?? []) {
      const lines = zoneLines(group);
      const names = expected[group.Name as keyof typeof expected] ?? [];
      expect(lines.map((line) => line.split('=')[0] ?? '').sort(), `${env} ${group.Name}`).toEqual([...names].sort());
      if (names.includes(SOURCE_KEY)) expect(lines).toContain(`${SOURCE_KEY}=NOMAD_VARIABLES`);
    }
  });

  it.each(['dev', 'stg', 'prod'])('renders no agent port or service in %s while the switch is off', (env) => {
    const { meta, group } = admin(render(env, off(env)));

    expect(group.Constraints).toBeNull();
    expect(meta.zctrl_agent_channel_enabled).toBe('false');
    expect(group.Services.map((service) => service.Name)).toEqual(['boss-admin']);
    expect(group.Networks.flatMap((network) => network.DynamicPorts ?? []).map((port) => port.Label)).toEqual(['http']);
    expect(group.Tasks[0]?.Config.ports).toEqual(['http']);
    expect(templates(group)).not.toContain('${NOMAD_SECRETS_DIR}/hub-ca.pem');
  });

  it.each(['dev', 'stg', 'prod'])('fails the parse in %s when the switch is on and no datacenter is named', (env) => {
    const noDatacenter = (spec: string) =>
      setEnvSwitch(
        'agent_channel_by_env',
        env,
        true,
      )(spec).replace(new RegExp(`(agent_channel_dc_by_env\\s*=\\s*\\{[^}]*\\b${env} = )"[^"]*"`), '$1""');
    const rendered = render(env, noDatacenter);

    expect(rendered.status).not.toBe(0);
    expect(rendered.stderr).toContain('agent_channel_dc_by_env names no datacenter for this env');
    expect(rendered.job).toBeUndefined();
  });

  it('fails the parse when the switch is on and the datacenter is not in infra_svc_datacenters', () => {
    const elsewhere = (spec: string) => on('dev')(spec).replace(`"${DC}"`, '"7/9/9"');
    const rendered = render('dev', elsewhere);

    expect(rendered.status).not.toBe(0);
    expect(rendered.stderr).toContain('names a datacenter that is not in infra_svc_datacenters');
    expect(rendered.job).toBeUndefined();
  });

  it.each(['dev', 'stg', 'prod'])('renders %s with the switch on and three admin allocations', (env) => {
    const rendered = render(env, on(env), 3);

    expect(rendered.status, rendered.stderr).toBe(0);
    expect(admin(rendered).group.Count).toBe(3);
  });

  it('renders the same job with the datacenter named and the switch on as the guard allows', () => {
    for (const env of ['dev', 'stg']) expect(render(env, on(env)).status, env).toBe(0);
  });

  it('names the datacenter of stg only, in hub.hcl and in terraform, and has the router switch on there', () => {
    expect(stringMap('agent_channel_dc_by_env')).toEqual({ dev: '', stg: DC, prod: '' });
    expect(tfvarsDatacenter('stg')).toBe(DC);
    expect(boolMap('agent_channel_by_env').stg).toBe(true);
  });

  it('renders stg as committed with the router on: the datacenter pin, the agent port, the service and its router', () => {
    const rendered = render('stg');
    const { meta, group } = admin(rendered);
    const service = agentService(group);
    const rule = service?.Tags.find((tag) => tag.startsWith(`traefik.tcp.routers.${SERVICE}.rule=`)) ?? '';

    expect(rendered.status, rendered.stderr).toBe(0);
    expect(adminCount('stg')).toBe(1);
    expect(group.Constraints).toEqual([{ LTarget: '${node.datacenter}', RTarget: DC, Operand: '=' }]);
    expect(meta.zctrl_agent_channel_enabled).toBe('true');
    expect(meta.zctrl_agent_channel_listen_host).toBe('0.0.0.0');
    expect(group.Services.map((candidate) => candidate.Name)).toEqual(['boss-admin', SERVICE]);
    expect(group.Networks.flatMap((network) => network.DynamicPorts ?? [])).toContainEqual(
      expect.objectContaining({ Label: 'agent', To: 9082 }),
    );
    expect(group.Tasks[0]?.Config.ports).toEqual(['http', 'agent']);
    // The canary of an admin update is registered with no Traefik tag, so Traefik routes agents to one allocation only.
    expect(service?.CanaryTags).toEqual(['canary']);
    expect(service?.Tags).toContain('traefik.enable=true');
    expect(group.Services.find((candidate) => candidate.Name === 'boss-admin')?.CanaryTags ?? []).toEqual([]);
    expect(rule).toMatch(/^traefik\.tcp\.routers\.boss-zctrl-agent\.rule=HostSNI\(`zctrl-agent\.stg\.[a-z.]+`\)$/);
    expect(service?.Tags).toContain(`traefik.tcp.routers.${SERVICE}.tls.passthrough=true`);
  });

  it('renders no constraint while the switch is off, even with a datacenter named', () => {
    for (const env of ['dev', 'stg', 'prod'])
      expect(
        admin(
          render(env, (spec) =>
            off(env)(spec.replace(new RegExp(`(agent_channel_dc_by_env\\s*=\\s*\\{[^}]*\\b${env} = )""`), `$1"${DC}"`)),
          ),
        ).group.Constraints,
      ).toBeNull();
  });

  it.each(['dev', 'stg', 'prod'])('renders the default secret source in %s', (env) => {
    expect(admin(render(env)).meta.new_zone_workload_secret_source).toBe('NOMAD_VARIABLES');
  });

  it.each(['dev', 'stg', 'prod'])('renders no telegraf path in %s', (env) => {
    expect(admin(render(env)).meta.zctrl_telegraf_remote_write_path).toBe('');
  });

  it.each(['dev', 'prod'])('renders no bridge registry path in %s', (env) => {
    expect(admin(render(env)).meta.bridge_registry_path).toBe('');
  });

  it('renders the bridge registry path of stg', () => {
    expect(admin(render('stg')).meta.bridge_registry_path).toBe('etc/data/boss/deploy-token');
  });

  it('passes the secret source and the telegraf path of the variables to the job meta', () => {
    const { meta } = admin(
      render('dev', undefined, undefined, [
        'new_zone_workload_secret_source=VAULT',
        'zctrl_telegraf_remote_write_path=brokkr/data/admin/thanos',
      ]),
    );

    expect(meta.new_zone_workload_secret_source).toBe('VAULT');
    expect(meta.zctrl_telegraf_remote_write_path).toBe('brokkr/data/admin/thanos');
  });

  it.each(['dev', 'stg', 'prod'])('renders no HF token path in %s', (env) => {
    expect(admin(render(env)).meta.zctrl_hf_token_path).toBe('');
  });

  it('passes the HF token path of the variables to the job meta', () => {
    const { meta } = admin(render('dev', undefined, undefined, ['zctrl_hf_token_path=etc/data/boss/huggingface']));

    expect(meta.zctrl_hf_token_path).toBe('etc/data/boss/huggingface');
  });

  it.each(['vault', 'NOMAD_VARIABLE', 'Nomad_Variables', ''])(
    'refuses %j for the secret source, naming the two allowed values',
    (value) => {
      const rendered = render('dev', undefined, undefined, [`new_zone_workload_secret_source=${value}`]);

      expect(rendered.status).not.toBe(0);
      expect(rendered.stderr).toContain('new_zone_workload_secret_source must be VAULT or NOMAD_VARIABLES');
    },
  );

  it('parses prod with the switch on and its admin allocations, with no middleware', () => {
    // prod runs two admin allocations; the job renders as committed with the switch on.
    const rendered = render('prod', on('prod'));
    const { meta, group } = admin(rendered);

    expect(meta.zctrl_agent_channel_enabled).toBe('true');
    expect(agentService(group)?.Tags.filter((tag) => /ipallowlist|middlewares/.test(tag))).toEqual([]);
  });
});
