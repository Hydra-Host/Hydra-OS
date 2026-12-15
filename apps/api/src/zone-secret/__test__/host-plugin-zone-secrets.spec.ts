import { BadRequestException } from '@nestjs/common';
import { HostPluginSealedSecrets } from 'src/device-secret/host-plugin-sealed-secrets';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ZONE_ID = '00000000-0000-0000-0000-111111111111';
const REQUEST_ID = '44444444-4444-4444-8444-444444444444';
const ACTOR = { userId: 'dcc-owner', email: 'dcc-owner@hydrahost.test', apiKeyId: 'dcc-key' };

describe('HostPluginSealedSecrets zone methods', () => {
  const zoneSecrets = {
    writeFor: vi.fn(),
    listVersionsFor: vi.fn(),
    requestRevealFor: vi.fn(),
    getRevealStatusFor: vi.fn(),
  };
  const access = { applyZoneSnmpDefault: vi.fn() };
  const binding = new HostPluginSealedSecrets(access as never, zoneSecrets as never);
  const untouched = () =>
    Object.values(zoneSecrets).every((fn) => fn.mock.calls.length === 0) &&
    access.applyZoneSnmpDefault.mock.calls.length === 0;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('forwards a valid write with its ifAbsent flag and returns the service result', async () => {
    zoneSecrets.writeFor.mockResolvedValue({ created: true, version: { version: 1 } });

    const result = await binding.writeZoneSecret({
      zoneId: ZONE_ID,
      purpose: 'NETRIS_CREDENTIALS',
      kind: 'USER',
      secret: { address: '10.0.0.1', username: 'n', password: 'p' },
      ifAbsent: true,
      actor: ACTOR,
    });

    expect(zoneSecrets.writeFor).toHaveBeenCalledWith(ACTOR, ZONE_ID, {
      purpose: 'NETRIS_CREDENTIALS',
      kind: 'USER',
      secret: { address: '10.0.0.1', username: 'n', password: 'p' },
      ifAbsent: true,
    });
    expect(result).toEqual({ created: true, version: { version: 1 } });
    expect(access.applyZoneSnmpDefault).not.toHaveBeenCalled();
  });

  it('publishes a rotated zone SNMP default written from the admin app, so the zone controllers read it again', async () => {
    zoneSecrets.writeFor.mockResolvedValue({ created: true, version: { version: 2 } });

    await binding.writeZoneSecret({
      zoneId: ZONE_ID,
      purpose: 'SNMP_PDU',
      kind: 'SNMP_V2C',
      secret: { community: 'rotated' },
      actor: ACTOR,
    });

    expect(access.applyZoneSnmpDefault).toHaveBeenCalledWith(ZONE_ID, 'SNMP_PDU', ACTOR.userId);
  });

  it('publishes nothing when an ifAbsent write kept the existing default', async () => {
    zoneSecrets.writeFor.mockResolvedValue({ created: false, version: { version: 1 } });

    await binding.writeZoneSecret({
      zoneId: ZONE_ID,
      purpose: 'SNMP_PDU',
      kind: 'SNMP_V2C',
      secret: { community: 'c' },
      ifAbsent: true,
      actor: ACTOR,
    });

    expect(access.applyZoneSnmpDefault).not.toHaveBeenCalled();
  });

  it('forwards list, reveal request and poll in the service argument order', async () => {
    await binding.listZoneSecretVersions({ zoneId: ZONE_ID });
    await binding.requestZoneSecretReveal({ zoneId: ZONE_ID, purpose: 'SNMP_DEFAULT', version: 2, actor: ACTOR });
    await binding.getZoneSecretRevealStatus({ zoneId: ZONE_ID, requestId: REQUEST_ID, actor: ACTOR });

    expect(zoneSecrets.listVersionsFor).toHaveBeenCalledWith(ZONE_ID);
    expect(zoneSecrets.requestRevealFor).toHaveBeenCalledWith(ACTOR, ZONE_ID, 'SNMP_DEFAULT', 2);
    expect(zoneSecrets.getRevealStatusFor).toHaveBeenCalledWith(ACTOR, ZONE_ID, REQUEST_ID);
  });

  it.each([
    ['a Netris write missing its password', 'NETRIS_CREDENTIALS', { address: 'a', username: 'u' }, 'secret.password'],
    ['an SNMP write with an empty community', 'SNMP_DEFAULT', { community: '' }, 'secret.community'],
    ['a Thanos write missing its url', 'THANOS_CREDENTIALS', { username: 'u', password: 'p' }, 'secret.url'],
    ['a write with a device purpose', 'BMC', { community: 'c' }, 'purpose'],
  ])('rejects %s with 400 before the service runs', async (_label, purpose, secret, path) => {
    const write = binding.writeZoneSecret({ zoneId: ZONE_ID, purpose, kind: 'USER', secret, actor: ACTOR });

    await expect(write).rejects.toBeInstanceOf(BadRequestException);
    await expect(write).rejects.toThrow(path);
    expect(untouched()).toBe(true);
  });

  it.each([
    ['a list with a non-uuid zone', () => binding.listZoneSecretVersions({ zoneId: 'zone-1' })],
    [
      'a reveal request for version 0',
      () => binding.requestZoneSecretReveal({ zoneId: ZONE_ID, purpose: 'SNMP_DEFAULT', version: 0, actor: ACTOR }),
    ],
    [
      'a reveal request for a version past the int4 column',
      () =>
        binding.requestZoneSecretReveal({
          zoneId: ZONE_ID,
          purpose: 'SNMP_DEFAULT',
          version: 2147483648,
          actor: ACTOR,
        }),
    ],
    [
      'a poll with no actor email',
      () =>
        binding.getZoneSecretRevealStatus({
          zoneId: ZONE_ID,
          requestId: REQUEST_ID,
          actor: { userId: 'u', email: '' },
        }),
    ],
  ])('rejects %s with 400 before the service runs', async (_label, call) => {
    await expect(call()).rejects.toBeInstanceOf(BadRequestException);
    expect(untouched()).toBe(true);
  });
});
