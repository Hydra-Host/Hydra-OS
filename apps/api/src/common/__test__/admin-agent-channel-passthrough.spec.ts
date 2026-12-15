// Pins the admin agent channel behind a Traefik TCP passthrough router on the SNI of its own DNS-only host, on
// in stg only. Render tests run `nomad job run -output` (offline, sends nothing) and skip without the nomad binary.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  groupBody,
  hasTemplate,
  HUB_JOB_DC,
  nomadDir,
  readTemplate,
  readTemplateIfPresent,
  renderHubJob,
  setEnvSwitch,
} from './env-template-test-helpers';

const SERVICE = 'boss-zctrl-agent';
const GUARD = '{{- with env "NOMAD_META_zctrl_agent_channel_listen_host" }}';
const HOST_GUARD = '{{- with env "NOMAD_META_zctrl_agent_channel_tls_host" }}';
const hasNomad = spawnSync('nomad', ['version'], { stdio: 'ignore' }).status === 0;
const hasFiles = hasTemplate('hub.hcl') && hasTemplate('admin.env.tpl');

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

const nomadvarsEnvs = hasTemplate('nomadvars')
  ? readdirSync(resolve(nomadDir, 'nomadvars'))
      .filter((name) => name.endsWith('.nomadvars'))
      .map((name) => name.replace('.nomadvars', ''))
  : [];

describe.skipIf(!hasFiles)('TCP router of the agent channel with TLS passthrough', () => {
  const service = hasFiles ? agentServiceBody() : '';
  const tags = tagLines(service);

  it('registers a second admin service on the agent port, only when the switch is on', () => {
    expect(service).toContain(`for_each = local.agent_channel_enabled ? ["${SERVICE}"] : []`);
    expect(service).toContain('port         = "agent"');
    expect(service).toContain('address_mode = "host"');
    expect(service).toContain('provider     = "nomad"');
    expect(service).toContain('task         = "admin"');
  });

  it('routes the SNI of the channel host and nothing else, as a passthrough TCP router on websecure', () => {
    expect(tags).toContain('"traefik.tcp.routers.${service.value}.rule=HostSNI(`${local.zctrl_agent_hostname}`)",');
    expect(tags).toContain('"traefik.tcp.routers.${service.value}.entrypoints=websecure",');
    expect(tags).toContain('"traefik.tcp.routers.${service.value}.tls=true",');
    expect(tags).toContain('"traefik.tcp.routers.${service.value}.tls.passthrough=true",');
    expect(tags).toContain('"traefik.tcp.routers.${service.value}.service=${service.value}",');
    expect(tags).toContain('"datacenter.${NOMAD_DC}",');
    expect(readTemplate('hub.hcl')).toMatch(/zctrl_agent_hostname\s+= "zctrl-agent\.\$\{var\.hh_env\}\./);
  });

  it('never matches every SNI, and has no HTTP router, certificate request, middleware or allowlist', () => {
    expect(service).not.toContain('HostSNI(`*`)');
    expect(service).not.toContain('traefik.http.routers');
    expect(service).not.toContain('traefik.http.services');
    expect(service).not.toContain('traefik.tls.cert');
    expect(service).not.toContain('PathPrefix');
    expect(service).not.toContain('admin_hostname');
    expect(tags.filter((tag) => /middlewares|ipallowlist|sourcerange/.test(tag))).toEqual([]);
    expect(readTemplate('hub.hcl')).not.toMatch(/source_ranges|ipallowlist/);
  });

  it('has no Traefik HTTP health check, which a gRPC listener would fail, and a tcp check that never restarts', () => {
    expect(service).not.toContain('healthcheck.path');
    const check = service.slice(service.indexOf('check {'));
    expect(check).toMatch(/type\s+= "tcp"/);
    expect(check).toMatch(/port\s+= "agent"/);
    expect(check).not.toContain('check_restart');
  });

  it('keeps the tcp check out of the deployment health gate: on_update = "ignore"', () => {
    const check = service.slice(service.indexOf('check {'));
    expect(check).toMatch(/on_update\s+= "ignore"/);
  });

  it('leaves the boss-admin service and router as they were', () => {
    const body = adminGroup();
    const start = body.indexOf('    service {\n      name         = "boss-admin"');
    const admin = body.slice(start, body.indexOf('\n    }\n', start));

    expect(admin).toContain('"traefik.http.routers.boss-admin.rule=Host(`${local.admin_hostname}`)",');
    expect(admin).toContain('"traefik.tls.cert=auto",');
    expect(admin).toContain('port         = "http"');
    expect(admin).not.toContain('tcp');
    expect(admin).not.toContain('passthrough');
  });

  it('adds the agent port and the docker port mapping only when the switch is on', () => {
    const body = adminGroup();
    expect(body).toContain('for_each = local.agent_channel_enabled ? [local.agent_channel_port] : []');
    expect(body).toContain('labels   = ["agent"]');
    expect(body).toContain('ports      = local.agent_channel_enabled ? ["http", "agent"] : ["http"]');
  });

  it('keeps the agent port and router out of the app and staff groups', () => {
    for (const group of ['app', 'staff']) {
      const body = groupBody(readTemplate('hub.hcl'), group);
      expect(body).not.toContain('agent_channel');
      expect(body).not.toContain('traefik.tcp');
    }
  });

  it('has one switch entry for each nomadvars file, and only stg is on', () => {
    expect(nomadvarsEnvs.length).toBeGreaterThan(0);
    expect(Object.keys(boolMap('agent_channel_by_env')).sort()).toEqual([...nomadvarsEnvs].sort());
    expect(boolMap('agent_channel_by_env')).toEqual({ dev: false, stg: true, prod: false });
    expect(readTemplate('hub.hcl')).toMatch(/agent_channel_by_env\s+= \{ dev = false, stg = true, prod = false \}/);
  });

  it('has one TLS-host entry for each nomadvars file, and only stg is on', () => {
    expect(Object.keys(boolMap('agent_channel_tls_by_env')).sort()).toEqual([...nomadvarsEnvs].sort());
    expect(boolMap('agent_channel_tls_by_env')).toEqual({ dev: false, stg: true, prod: false });
    expect(readTemplate('hub.hcl')).toMatch(/agent_channel_tls_by_env\s+= \{ dev = false, stg = true, prod = false \}/);
  });

  it('keeps the switch out of the nomadvars files that docs.hcl and connect.hcl also read', () => {
    for (const env of nomadvarsEnvs) expect(readTemplate(`nomadvars/${env}.nomadvars`)).not.toContain('zctrl_agent');
  });
});

describe.skipIf(!hasFiles)('nomad/admin.env.tpl agent channel block', () => {
  const template = readTemplateIfPresent('admin.env.tpl');
  const block = template.slice(template.indexOf(GUARD));

  it('renders the listener address from the listen-host meta, and only when that meta is not empty', () => {
    expect(template.split(GUARD)).toHaveLength(2);
    expect(block).toContain(
      '\nBRIDGE_AGENT_CHANNEL_LISTEN_ADDR={{ . }}:{{ env "NOMAD_META_zctrl_agent_channel_port" }}\n',
    );
    expect(block).not.toContain('ZCTRL_AGENT_CHANNEL_TLS_HOST');
    expect(template.match(/BRIDGE_AGENT_CHANNEL_LISTEN_ADDR=/g)).toHaveLength(1);
    // The block closes right after the address line; later template sections follow it.
    expect(block).toContain('{{ env "NOMAD_META_zctrl_agent_channel_port" }}\n{{- end }}');
  });

  it('renders the TLS host on its own, outside the router switch guard, from the TLS-host meta', () => {
    expect(template.split(HOST_GUARD)).toHaveLength(2);
    const hostBlock = template.slice(template.indexOf(HOST_GUARD), template.indexOf(GUARD));
    expect(hostBlock).toContain('\nZCTRL_AGENT_CHANNEL_TLS_HOST={{ . }}\n');
    expect(hostBlock).not.toContain('zctrl_agent_channel_enabled');
    expect(hostBlock).not.toContain('LISTEN_ADDR');
    expect(template.match(/ZCTRL_AGENT_CHANNEL_TLS_HOST=/g)).toHaveLength(1);
  });

  it('renders the TLS host wherever it renders the install URL: the code and the token go to that host', () => {
    // BRIDGE_AGENT_INSTALL_BASE_URL (admin host) is rendered only under the router switch, and so is the TLS host.
    expect(readTemplate('hub.hcl')).toMatch(/agent_channel_tls_host\s+= local\.agent_channel_enabled \|\|/);
    expect(template).toContain('BRIDGE_AGENT_INSTALL_BASE_URL=https://{{ env "NOMAD_META_admin_base_url" }}');
    expect(template).toContain('ZCTRL_AGENT_CHANNEL_TLS_HOST={{ . }}');
  });

  it('gives the zctrl-agent host a TCP passthrough router only: no HTTP router and no Traefik certificate', () => {
    const job = readTemplate('hub.hcl');
    const start = job.indexOf('for_each = local.agent_channel_enabled ? ["boss-zctrl-agent"]');
    const tags = job.slice(start, job.indexOf(']', job.indexOf('tags = [', start)));
    expect(tags).toContain('traefik.tcp.routers.${service.value}.tls.passthrough=true');
    expect(tags).not.toContain('traefik.http.');
    expect(tags).not.toContain('tls.cert');
  });

  it('is rendered by the admin task only, never the app or staff task', () => {
    const job = readTemplate('hub.hcl');
    expect(job.slice(0, job.indexOf('task "admin"'))).not.toContain('admin.env.tpl');
    for (const name of readdirSync(nomadDir).filter((file) => file.endsWith('.tpl') && file !== 'admin.env.tpl')) {
      expect(readTemplate(name), name).not.toContain('ZCTRL_AGENT_CHANNEL_TLS_HOST');
    }
  });
});

interface Group {
  Name: string;
  Constraints?: Array<{ LTarget: string }> | null;
  Services: Array<{
    Name: string;
    PortLabel: string;
    Tags: string[];
    Checks: Array<{ Type: string; CheckRestart: unknown; OnUpdate: string }>;
  }>;
  Networks: Array<{ DynamicPorts?: Array<{ Label: string; To: number }> }>;
  Tasks: Array<{ Config: { ports: string[] } }>;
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
  const render = (env: string, edit?: (spec: string) => string, adminCount?: number): Rendered => {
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
    return renderHubJob<NonNullable<Rendered['job']>>(env, { file, varFile });
  };
  const admin = (rendered: Rendered) => {
    const group = rendered.job?.TaskGroups.find((candidate) => candidate.Name === 'admin');
    if (group === undefined || rendered.job === undefined) throw new Error(`no admin group: ${rendered.stderr}`);
    return { meta: rendered.job.Meta, group };
  };
  const flip = (map: string, env: string) => setEnvSwitch(map, env, true);
  // The router switch needs a datacenter for the admin group (agent_channel_dc_guard), so name the fixture one with it.
  const on = (env: string) => (spec: string) =>
    flip(
      'agent_channel_by_env',
      env,
    )(spec).replace(new RegExp(`(agent_channel_dc_by_env\\s*=\\s*\\{[^}]*\\b${env} = )""`), `$1"${DC}"`);
  const tlsOn = (env: string) => flip('agent_channel_tls_by_env', env);
  // The router switch off, for the state an env has before its router step (stg is on as committed).
  const off = (env: string) => setEnvSwitch('agent_channel_by_env', env, false);
  const tlsOnly = (env: string) => (spec: string) => off(env)(tlsOn(env)(spec));

  it.each(nomadvarsEnvs)('parses %s as committed', (env) => {
    const rendered = render(env);
    expect(rendered.status, rendered.stderr).toBe(0);
  });

  it.each([
    ['dev', ''],
    ['stg', 'etc/data/boss/nomad-ca'],
    ['prod', ''],
  ])('renders the hub Nomad CA KEK record of %s as "%s"', (env, record) => {
    const rendered = render(env);
    expect(rendered.status, rendered.stderr).toBe(0);
    expect(admin(rendered).meta.nomad_ca_kek_kv).toBe(record);
  });

  it.each([
    ['dev', ''],
    ['stg', 'stg'],
    ['prod', ''],
  ])('renders the zone controller bootstrap env name of %s as "%s"', (env, name) => {
    const rendered = render(env);
    expect(rendered.status, rendered.stderr).toBe(0);
    expect(admin(rendered).meta.zctrl_bootstrap_env_name).toBe(name);
  });

  it.each(['dev', 'prod'])('renders no TLS host and no listener in %s with both switches off', (env) => {
    const rendered = render(env);
    expect(rendered.status, rendered.stderr).toBe(0);
    const { meta, group } = admin(rendered);
    expect(meta.zctrl_agent_channel_enabled).toBe('false');
    expect(meta.zctrl_agent_channel_tls_host).toBe('');
    expect(meta.zctrl_agent_channel_listen_host).toBe('');
    expect(group.Services.map((service) => service.Name)).not.toContain(SERVICE);
  });

  it('renders stg as committed with the TLS host, a 0.0.0.0 listener, the agent port, the service, the router and the datacenter pin', () => {
    const rendered = render('stg');
    expect(rendered.status, rendered.stderr).toBe(0);
    const { meta, group } = admin(rendered);
    const service = group.Services.find((candidate) => candidate.Name === SERVICE);
    expect(meta.zctrl_agent_channel_tls_host).toMatch(/^zctrl-agent\.stg\.[a-z.]+$/);
    expect(meta.zctrl_agent_channel_enabled).toBe('true');
    expect(meta.zctrl_agent_channel_listen_host).toBe('0.0.0.0');
    expect(meta.zctrl_agent_channel_port).toBe('9082');
    expect(group.Services.map((candidate) => candidate.Name)).toEqual(['boss-admin', SERVICE]);
    expect(service?.Tags).toContain(`traefik.tcp.routers.${SERVICE}.tls.passthrough=true`);
    expect(group.Networks.flatMap((network) => network.DynamicPorts ?? []).map((port) => port.Label)).toEqual([
      'http',
      'agent',
    ]);
    expect(group.Tasks[0]?.Config.ports).toEqual(['http', 'agent']);
    expect((group.Constraints ?? []).map((constraint) => constraint.LTarget)).toEqual(['${node.datacenter}']);
  });

  it('renders stg with the router switch off as the TLS-only state: loopback listener, no port, service, router or pin', () => {
    const rendered = render('stg', off('stg'));
    expect(rendered.status, rendered.stderr).toBe(0);
    const { meta, group } = admin(rendered);
    expect(meta.zctrl_agent_channel_tls_host).toMatch(/^zctrl-agent\.stg\.[a-z.]+$/);
    expect(meta.zctrl_agent_channel_enabled).toBe('false');
    expect(meta.zctrl_agent_channel_listen_host).toBe('127.0.0.1');
    expect(group.Services.map((service) => service.Name)).toEqual(['boss-admin']);
    expect(group.Tasks[0]?.Config.ports).toEqual(['http']);
    expect((group.Constraints ?? []).map((constraint) => constraint.LTarget)).not.toContain('${node.datacenter}');
  });

  it.each(['dev', 'stg', 'prod'])(
    'renders the TLS host and a loopback listener in %s with only the TLS-host switch on: no port, no service, no router',
    (env) => {
      const rendered = render(env, tlsOnly(env));
      expect(rendered.status, rendered.stderr).toBe(0);
      const { meta, group } = admin(rendered);
      expect(meta.zctrl_agent_channel_tls_host).toBe(meta.zctrl_agent_base_url);
      expect(meta.zctrl_agent_channel_tls_host).toMatch(new RegExp(`^zctrl-agent\\.${env}\\.[a-z.]+$`));
      expect(meta.zctrl_agent_channel_enabled).toBe('false');
      // Loopback, not 0.0.0.0: the allocation's bridge address is reachable from the client host and from other
      // allocations even with no port mapping, loopback is reachable from the allocation's own tasks only.
      expect(meta.zctrl_agent_channel_listen_host).toBe('127.0.0.1');
      expect(meta.zctrl_agent_channel_port).toBe('9082');
      expect(group.Services.map((service) => service.Name)).not.toContain(SERVICE);
      expect(group.Networks.flatMap((network) => network.DynamicPorts ?? []).map((port) => port.Label)).not.toContain(
        'agent',
      );
      expect(group.Tasks[0]?.Config.ports).toEqual(['http']);
    },
  );

  it.each(['dev', 'stg', 'prod'])(
    'renders the agent port and the passthrough router in %s with the switch on',
    (env) => {
      // prod runs two admin allocations today, which the guard refuses; the render shape is checked with one.
      const rendered = render(env, on(env), 1);
      expect(rendered.status, rendered.stderr).toBe(0);
      const { meta, group } = admin(rendered);
      const service = group.Services.find((candidate) => candidate.Name === SERVICE);
      const ports = group.Networks.flatMap((network) => network.DynamicPorts ?? []);

      expect(meta.zctrl_agent_channel_enabled).toBe('true');
      expect(meta.zctrl_agent_channel_tls_host).toBe(meta.zctrl_agent_base_url);
      expect(meta.zctrl_agent_channel_listen_host).toBe('0.0.0.0');
      expect(meta.zctrl_agent_base_url).toMatch(new RegExp(`^zctrl-agent\\.${env}\\.[a-z.]+$`));
      expect(ports).toContainEqual(expect.objectContaining({ Label: 'agent', To: 9082 }));
      expect(group.Tasks[0]?.Config.ports).toEqual(['http', 'agent']);
      expect(service?.PortLabel).toBe('agent');
      expect(service?.Tags).toEqual([
        'traefik.enable=true',
        'datacenter.${NOMAD_DC}',
        `traefik.tcp.routers.${SERVICE}.rule=HostSNI(\`${meta.zctrl_agent_base_url}\`)`,
        `traefik.tcp.routers.${SERVICE}.entrypoints=websecure`,
        `traefik.tcp.routers.${SERVICE}.tls=true`,
        `traefik.tcp.routers.${SERVICE}.tls.passthrough=true`,
        `traefik.tcp.routers.${SERVICE}.service=${SERVICE}`,
      ]);
      // The rendered job carries the setting: this check must never fail or revert a release.
      expect(service?.Checks.map((check) => [check.Type, check.CheckRestart, check.OnUpdate])).toEqual([
        ['tcp', null, 'ignore'],
      ]);
    },
  );

  it.each(['dev', 'stg', 'prod'])('renders no agent port, service or router in %s while the switch is off', (env) => {
    const { meta, group } = admin(render(env, off(env)));

    expect(meta.zctrl_agent_channel_enabled).toBe('false');
    expect(group.Services.map((service) => service.Name)).toEqual(['boss-admin']);
    expect(group.Networks.flatMap((network) => network.DynamicPorts ?? []).map((port) => port.Label)).toEqual(['http']);
    expect(group.Tasks[0]?.Config.ports).toEqual(['http']);
  });
});
