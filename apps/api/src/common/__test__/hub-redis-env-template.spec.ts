// Proves that nomad/hub.hcl and nomad/brokkr.env.tpl agree on the Redis path and the hosts of the hub.
import { describe, expect, it } from 'vitest';
import { hasTemplate, readTemplate } from './env-template-test-helpers';

describe.skipIf(!hasTemplate('hub.hcl'))('redis path and hosts of the hub spec', () => {
  it('reads REDIS_URL from the redis_path meta', () => {
    const template = readTemplate('brokkr.env.tpl');
    expect(template).toMatch(/\{\{ with secret \(env "NOMAD_META_redis_path"\) \}\}\nREDIS_URL=/);
    expect(template).not.toContain('"etc/data/boss/redis-io"');
  });

  it('sets the redis_path meta to the one Redis record of the hub', () => {
    const spec = readTemplate('hub.hcl');
    expect(spec).toContain('redis_path            = local.redis_path');
    expect(spec).toContain('redis_path           = "etc/data/boss/redis-io"');
  });

  it('serves the hub host and the vanity host', () => {
    const spec = readTemplate('hub.hcl');
    expect(spec).toContain('fronts               = { boss = local.hostname, boss-vanity = var.vanity_urls.app }');
    expect(spec).toContain('for_each = local.fronts');
  });

  it('trusts the origin of each front that the hub serves', () => {
    expect(readTemplate('hub.hcl')).toContain(
      'trusted_origins       = join(",", [for host in values(local.fronts) : "https://${host}"])',
    );
    expect(readTemplate('brokkr.env.tpl')).toContain(
      'BETTER_AUTH_TRUSTED_ORIGINS={{ env "NOMAD_META_trusted_origins" }}',
    );
  });
});
