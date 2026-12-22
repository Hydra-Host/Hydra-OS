import { describe, expect, it } from 'vitest';

import { ZoneControllerPresenceHashSchema } from '../presence.js';

const HASH = {
  instance_id: 'zctrl-a',
  is_leader: 'True',
  brokkr_worker_version: '1.4.0',
  brokkr_live_version: '2026.10.01',
  registered_at: '1760000000.25',
  interfaces_json: '[]',
  active_plugins_json: '[]',
  dhcp_standby_health: 'null',
};

describe('ZoneControllerPresenceHashSchema', () => {
  it('parses the hash a zone controller writes', () => {
    expect(ZoneControllerPresenceHashSchema.parse(HASH)).toEqual(HASH);
  });

  it('accepts a hash with only instance_id', () => {
    expect(ZoneControllerPresenceHashSchema.parse({ instance_id: 'zctrl-a' })).toEqual({ instance_id: 'zctrl-a' });
  });

  it('drops a field it does not declare', () => {
    expect(ZoneControllerPresenceHashSchema.parse({ ...HASH, newer_field: 'dropped' })).toEqual(HASH);
  });

  it('keeps capabilities_json and accepts a hash from a zone controller that sends none', () => {
    const withCapabilities = { ...HASH, capabilities_json: '{"plan_format":1}' };
    expect(ZoneControllerPresenceHashSchema.parse(withCapabilities)).toEqual(withCapabilities);
    expect(ZoneControllerPresenceHashSchema.parse(HASH)).not.toHaveProperty('capabilities_json');
  });

  it('parses for a hub whose schema predates capabilities_json, which drops the field', () => {
    const olderHubSchema = ZoneControllerPresenceHashSchema.omit({ capabilities_json: true });
    expect(olderHubSchema.parse({ ...HASH, capabilities_json: '{"plan_format":1}' })).toEqual(HASH);
  });

  it.each([{}, { instance_id: '' }])('rejects %j', (hash) => {
    expect(ZoneControllerPresenceHashSchema.safeParse(hash).success).toBe(false);
  });
});
