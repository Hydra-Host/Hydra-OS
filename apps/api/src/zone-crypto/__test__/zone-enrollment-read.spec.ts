// ZoneRegistrationTokenService.getEnrollment: the operator gate comes first, the answer carries a fingerprint and never the key or backup.
import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { AuthType } from '../../auth/identity-context';
import { ContextService } from '../../common/context/context.service';
import { PrismaClient } from '../../prisma/prisma.client';
import { ZoneRedisAclService } from '../../zones/zone-redis-acl.service';
import { ZoneCryptoRepository } from '../zone-crypto.repository';
import { ZoneRegistrationTokenService } from '../zone-registration-token.service';

const ZONE_ID = '00000000-0000-4000-8000-000000000001';
const ZONE_PUB = 'ab'.repeat(32);
const ENROLLED_AT = new Date('2026-12-01T10:00:00.000Z');

describe('ZoneRegistrationTokenService.getEnrollment', () => {
  let service: ZoneRegistrationTokenService;
  let zoneFindUnique: Mock;
  let findEnrollmentByZoneId: Mock;
  let requirePermission: Mock;
  let context: { identity: { authType: AuthType } | undefined; requirePermission: Mock };

  beforeEach(async () => {
    zoneFindUnique = vi.fn().mockResolvedValue({ id: ZONE_ID, deletedAt: null });
    findEnrollmentByZoneId = vi.fn();
    requirePermission = vi.fn();
    context = { identity: { authType: AuthType.Session }, requirePermission };

    const module = await Test.createTestingModule({
      providers: [
        ZoneRegistrationTokenService,
        { provide: PrismaClient, useValue: { zone: { findUnique: zoneFindUnique } } },
        { provide: ZoneCryptoRepository, useValue: { findEnrollmentByZoneId } },
        { provide: ContextService, useValue: context },
        { provide: ZoneRedisAclService, useValue: { issueOnFirstRegistration: vi.fn() } },
        { provide: PLUGIN_EVENT_BUS, useValue: { emit: vi.fn() } },
        {
          provide: `LoggerService${ZoneRegistrationTokenService.name}`,
          useValue: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        },
      ],
    }).compile();
    service = module.get(ZoneRegistrationTokenService);
  });

  it('returns the SHA-256 fingerprint of the zone key, the generation and the enrollment time', async () => {
    findEnrollmentByZoneId.mockResolvedValue({
      zoneId: ZONE_ID,
      zonePub: ZONE_PUB,
      generation: 3,
      enrolledAt: ENROLLED_AT,
    });

    await expect(service.getEnrollment(ZONE_ID)).resolves.toEqual({
      enrollment: {
        zonePubFingerprint: createHash('sha256').update(ZONE_PUB).digest('hex'),
        generation: 3,
        enrolledAt: ENROLLED_AT,
      },
    });
    expect(findEnrollmentByZoneId).toHaveBeenCalledWith(ZONE_ID);
  });

  it('never returns the key or the backup blob', async () => {
    findEnrollmentByZoneId.mockResolvedValue({
      zoneId: ZONE_ID,
      zonePub: ZONE_PUB,
      generation: 1,
      enrolledAt: ENROLLED_AT,
      bridgeCryptoBlob: 'sealed',
    });

    const body = JSON.stringify(await service.getEnrollment(ZONE_ID));

    expect(body).not.toContain(ZONE_PUB);
    expect(body).not.toContain('sealed');
  });

  it('answers a null enrollment for a zone no zone controller has enrolled', async () => {
    findEnrollmentByZoneId.mockResolvedValue(null);

    await expect(service.getEnrollment(ZONE_ID)).resolves.toEqual({ enrollment: null });
  });

  it('requires zone:register before it looks at the zone', async () => {
    requirePermission.mockImplementation(() => {
      throw new ForbiddenException();
    });

    await expect(service.getEnrollment(ZONE_ID)).rejects.toBeInstanceOf(ForbiddenException);
    expect(requirePermission).toHaveBeenCalledWith('zone', 'register');
    expect(zoneFindUnique).not.toHaveBeenCalled();
    expect(findEnrollmentByZoneId).not.toHaveBeenCalled();
  });

  it('refuses an API key, even one that holds the permission', async () => {
    context.identity = { authType: AuthType.ApiKey };

    await expect(service.getEnrollment(ZONE_ID)).rejects.toBeInstanceOf(ForbiddenException);
    expect(zoneFindUnique).not.toHaveBeenCalled();
  });

  it('refuses a caller with no identity', async () => {
    context.identity = undefined;

    await expect(service.getEnrollment(ZONE_ID)).rejects.toBeInstanceOf(ForbiddenException);
    expect(requirePermission).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown zone', null],
    ['a soft-deleted zone', { id: ZONE_ID, deletedAt: new Date() }],
  ])('answers 404 for %s', async (_label, zone) => {
    zoneFindUnique.mockResolvedValue(zone);

    await expect(service.getEnrollment(ZONE_ID)).rejects.toBeInstanceOf(NotFoundException);
    expect(findEnrollmentByZoneId).not.toHaveBeenCalled();
  });
});
