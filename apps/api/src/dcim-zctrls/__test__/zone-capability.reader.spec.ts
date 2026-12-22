import type { ZctrlCapabilities } from '@repo/hub-zctrl-protocol';
import { describe, expect, it } from 'vitest';
import { parseZctrlCapabilities, ZoneCapabilityReader } from '../zone-capability.reader';
import { fakePresenceRedis, fresh } from './fake-presence-redis';

const ZONE = '550e8400-e29b-41d4-a716-446655440000';

const CAPABILITIES: ZctrlCapabilities = {
  hub_zctrl_protocol: { min: 1, max: 1 },
  sagas: ['provision', 'deprovision'],
  plan_format: 1,
};

function setup(hashes: Record<string, Record<string, string>> | Error) {
  const redis = fakePresenceRedis(hashes);
  return { redis, reader: new ZoneCapabilityReader(redis as never) };
}

const key = (instanceId: string) => `${ZONE}:bridge:instance:${instanceId}`;
const stale = () => String(Date.now() / 1000 - 25);

function hash(instanceId: string, capabilities?: unknown, registeredAt = fresh()): Record<string, string> {
  return {
    instance_id: instanceId,
    registered_at: registeredAt,
    ...(capabilities === undefined ? {} : { capabilities_json: JSON.stringify(capabilities) }),
  };
}

describe('ZoneCapabilityReader', () => {
  it('advertises the capabilities of the one live zone controller and scans only the zone', async () => {
    const { redis, reader } = setup({ [key('zctrl-a')]: hash('zctrl-a', CAPABILITIES) });

    await expect(reader.read(ZONE)).resolves.toEqual(CAPABILITIES);
    expect(redis.scan).toHaveBeenCalledWith('0', 'MATCH', `${ZONE}:bridge:instance:*`, 'COUNT', expect.any(Number));
  });

  it('advertises the field-by-field intersection of every live zone controller', async () => {
    const { reader } = setup({
      [key('zctrl-a')]: hash('zctrl-a', {
        hub_zctrl_protocol: { min: 1, max: 3 },
        sagas: ['provision', 'deprovision', 'collection'],
        plan_format: 2,
      }),
      [key('zctrl-b')]: hash('zctrl-b', {
        hub_zctrl_protocol: { min: 2, max: 4 },
        sagas: ['collection', 'provision'],
        plan_format: 1,
      }),
    });

    await expect(reader.read(ZONE)).resolves.toEqual({
      hub_zctrl_protocol: { min: 2, max: 3 },
      sagas: ['provision', 'collection'],
      plan_format: 1,
    });
  });

  it('advertises nothing when two live zone controllers share no protocol version', async () => {
    const { reader } = setup({
      [key('zctrl-a')]: hash('zctrl-a', { ...CAPABILITIES, hub_zctrl_protocol: { min: 1, max: 1 } }),
      [key('zctrl-b')]: hash('zctrl-b', { ...CAPABILITIES, hub_zctrl_protocol: { min: 2, max: 2 } }),
    });

    await expect(reader.read(ZONE)).resolves.toBeNull();
  });

  it('advertises nothing when only two of three live zone controllers share a protocol version', async () => {
    const { reader } = setup({
      [key('zctrl-a')]: hash('zctrl-a', { ...CAPABILITIES, hub_zctrl_protocol: { min: 1, max: 2 } }),
      [key('zctrl-b')]: hash('zctrl-b', { ...CAPABILITIES, hub_zctrl_protocol: { min: 2, max: 3 } }),
      [key('zctrl-c')]: hash('zctrl-c', { ...CAPABILITIES, hub_zctrl_protocol: { min: 4, max: 5 } }),
    });

    await expect(reader.read(ZONE)).resolves.toBeNull();
  });

  it('advertises the one protocol version that two touching ranges share', async () => {
    const { reader } = setup({
      [key('zctrl-a')]: hash('zctrl-a', { ...CAPABILITIES, hub_zctrl_protocol: { min: 1, max: 2 } }),
      [key('zctrl-b')]: hash('zctrl-b', { ...CAPABILITIES, hub_zctrl_protocol: { min: 2, max: 3 } }),
    });

    await expect(reader.read(ZONE)).resolves.toEqual({ ...CAPABILITIES, hub_zctrl_protocol: { min: 2, max: 2 } });
  });

  it('advertises nothing when the only live zone controller advertises a protocol range with min above max', async () => {
    const { reader } = setup({
      [key('zctrl-a')]: hash('zctrl-a', { ...CAPABILITIES, hub_zctrl_protocol: { min: 2, max: 1 } }),
    });

    await expect(reader.read(ZONE)).resolves.toBeNull();
  });

  it('advertises nothing when one live zone controller predates capabilities_json', async () => {
    const { reader } = setup({
      [key('zctrl-a')]: hash('zctrl-a', CAPABILITIES),
      [key('zctrl-old')]: hash('zctrl-old'),
    });

    await expect(reader.read(ZONE)).resolves.toBeNull();
  });

  it.each([
    ['is not JSON', { capabilities_json: '{not json' }],
    ['lacks a field', { capabilities_json: JSON.stringify({ sagas: [], plan_format: 1 }) }],
    ['is JSON null', { capabilities_json: 'null' }],
    ['is empty', { capabilities_json: '' }],
  ])('advertises nothing when the capabilities_json of a live zone controller %s', async (_label, field) => {
    const { reader } = setup({
      [key('zctrl-a')]: hash('zctrl-a', CAPABILITIES),
      [key('zctrl-b')]: { ...hash('zctrl-b'), ...field },
    });

    await expect(reader.read(ZONE)).resolves.toBeNull();
  });

  it('advertises nothing when a live hash has no instance id', async () => {
    const { reader } = setup({
      [key('zctrl-a')]: hash('zctrl-a', CAPABILITIES),
      [key('ghost')]: { registered_at: fresh(), capabilities_json: JSON.stringify(CAPABILITIES) },
    });

    await expect(reader.read(ZONE)).resolves.toBeNull();
  });

  it('ignores a zone controller whose presence is stale, with or without capabilities', async () => {
    const { reader } = setup({
      [key('zctrl-a')]: hash('zctrl-a', CAPABILITIES),
      [key('zctrl-stale')]: hash('zctrl-stale', { ...CAPABILITIES, sagas: [] }, stale()),
      [key('zctrl-stale-old')]: hash('zctrl-stale-old', undefined, stale()),
      [key('zctrl-expired')]: {},
    });

    await expect(reader.read(ZONE)).resolves.toEqual(CAPABILITIES);
  });

  it('advertises nothing when no zone controller is live', async () => {
    await expect(setup({}).reader.read(ZONE)).resolves.toBeNull();
    await expect(
      setup({ [key('zctrl-a')]: hash('zctrl-a', CAPABILITIES, stale()) }).reader.read(ZONE),
    ).resolves.toBeNull();
  });

  it('drops a capability field that a newer zone controller adds', async () => {
    const { reader } = setup({ [key('zctrl-new')]: hash('zctrl-new', { ...CAPABILITIES, firmware_formats: ['x'] }) });

    await expect(reader.read(ZONE)).resolves.toEqual(CAPABILITIES);
  });

  it('throws when redis cannot be scanned', async () => {
    await expect(setup(new Error('ECONNREFUSED')).reader.read(ZONE)).rejects.toThrow('ECONNREFUSED');
  });
});

describe('parseZctrlCapabilities', () => {
  it('answers null for an absent field', () => {
    expect(parseZctrlCapabilities(undefined)).toBeNull();
  });

  it('answers null for a protocol range with min above max', () => {
    const inverted = { ...CAPABILITIES, hub_zctrl_protocol: { min: 2, max: 1 } };
    expect(parseZctrlCapabilities(JSON.stringify(inverted))).toBeNull();
  });

  it('parses the JSON a zone controller writes', () => {
    expect(parseZctrlCapabilities(JSON.stringify(CAPABILITIES))).toEqual(CAPABILITIES);
  });
});
