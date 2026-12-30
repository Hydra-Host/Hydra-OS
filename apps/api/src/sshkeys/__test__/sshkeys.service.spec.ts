import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { sshKeyCreateLockKey } from '@repo/utils';
import { ContextService } from 'src/common/context/context.service';
import { EventLogService } from 'src/event-log/event-log.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SshKeysService } from '../sshkeys.service';

const ED25519_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKVkht1ZdckTEe2WZwwFgJX+cot8xSf5CAYaYqGtQKJ6';
const ED25519_FP = 'SHA256:TCzqHyUTYIf0YZCdq/F9k8JPYKElvkd39ZBWhP5mEAo';
const ED25519_BODY = ED25519_KEY.slice('ssh-ed25519 '.length);
const WRAPPED_ED25519_KEY = `ssh-ed25519 ${ED25519_BODY.slice(0, 12)}\n${ED25519_BODY.slice(12)}`;
const FORMATTED_ED25519_KEYS: [string, string][] = [
  ['LF', `# workstation\n${ED25519_KEY}\n`],
  ['CRLF', `# workstation\r\n${ED25519_KEY}\r\n`],
  ['CR', `# workstation\r${ED25519_KEY}\r`],
  ['comment lines', `# first\n# second\n${ED25519_KEY}`],
  ['wrapped key material', WRAPPED_ED25519_KEY],
];
const RSA_KEY =
  'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDTVCjsmjg+UnNJqs8YIkkNAJ71PQLtSvX1G9gMM2xsMfStWOqy6aAnqi4LnPoaWdGe3fZ9hNGuEb7+1URcmR4Ei9rnN7tsXVuuUUY3Odn0Q0qk3SmcGgB7/BCRzt/SMfKUs56eoi2fNWsMmE6BaeXT1NWaW9rHfN3qeUMfVrjKWtQxgtV2cmGZblbC3vUoYuzLFwWLSvmfgw8b4uQNss6QbPSVLZMIimEgClhBBote+pHCOh1RIJsMwEvkUj8fQIqFzgL48x0Xl0mdkeZgbyNix5OnOSr0KVfVKhPSmH5kfbeP0A8yqNs8ZYjwytR149JVFWF1sqD0C56gMcOLw2L/';
const RSA_FP = 'SHA256:aeL9crp+6yty3hfWs/JzcnEcVMXjjDokWCGo2XlWnhk';
const SK_ED25519_KEY =
  'sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIKVkht1ZdckTEe2WZwwFgJX+cot8xSf5CAYaYqGtQKJ6AAAABHNzaDo=';
const SK_ED25519_FP = 'SHA256:i7I0AdoiIJNP709tD0KkTi7Ulhv8BtpY1bGoHRwhKyY';
const ECDSA_KEY =
  'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBL3EUCZt7l876ee9C5K0pPnlSvcc0ZC1BCd1vlRDIMHWTvrJJhMeoNCN4lQsyI9TceMIsIZvANrsgFv5GGArlCc=';
const ECDSA_FP = 'SHA256:n1otMcHCErs3nlWhl4AIxDE2oQDoCXSTOvRB8TneF/c';

const CURRENT_USER_ID = 'user-1';
const CURRENT_ORG_ID = 'org-1';

describe('SshKeysService', () => {
  let service: SshKeysService;

  const mockPrisma = {
    sshKeys: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateManyAndReturn: vi.fn(),
    },
    member: {
      findMany: vi.fn(),
    },
    $executeRaw: vi.fn(),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(mockPrisma)),
  };

  const mockContext = {
    userId: CURRENT_USER_ID,
    organizationId: CURRENT_ORG_ID,
    requirePermission: vi.fn(),
    actorFields: vi.fn(() => ({
      actorType: 'UI',
      actorId: CURRENT_USER_ID,
      actorLabel: 'a@example.com',
      apiKeyId: null,
      apiKeyLabel: null,
    })),
    requestFields: vi.fn(() => ({ method: 'POST', path: '/api/v1/ssh-keys', ipAddress: null, userAgent: null })),
    requestId: 'req-1',
    finalizeIntents: vi.fn(),
  };

  const mockEventLog = { recordInTransaction: vi.fn().mockResolvedValue(undefined) };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SshKeysService,
        { provide: PrismaClient, useValue: mockPrisma },
        { provide: ContextService, useValue: mockContext },
        { provide: EventLogService, useValue: mockEventLog },
      ],
    }).compile();

    service = module.get<SshKeysService>(SshKeysService);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('getFingerprint', () => {
    it('computes the fingerprint for a valid ed25519 key', async () => {
      await expect(service.getFingerprint(ED25519_KEY)).resolves.toBe(ED25519_FP);
    });

    it('computes the fingerprint for a valid rsa key', async () => {
      await expect(service.getFingerprint(RSA_KEY)).resolves.toBe(RSA_FP);
    });

    it('computes the fingerprint for a valid ecdsa key', async () => {
      await expect(service.getFingerprint(ECDSA_KEY)).resolves.toBe(ECDSA_FP);
    });

    it('computes the fingerprint for a valid FIDO sk-ssh-ed25519 key', async () => {
      await expect(service.getFingerprint(SK_ED25519_KEY)).resolves.toBe(SK_ED25519_FP);
    });

    it('tolerates a comment field after the key body', async () => {
      await expect(service.getFingerprint(`${ED25519_KEY} user@host`)).resolves.toBe(ED25519_FP);
    });

    it.each(FORMATTED_ED25519_KEYS)('normalizes %s before fingerprinting', async (_, key) => {
      await expect(service.getFingerprint(key)).resolves.toBe(ED25519_FP);
    });

    it('rejects an incomplete key with fewer than 2 fields', async () => {
      await expect(service.getFingerprint('ssh-ed25519')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a key of unknown type', async () => {
      await expect(service.getFingerprint('ssh-unknown AAAAB3Nz')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects the trailing-type-token edge case with a clean BadRequestException', async () => {
      await expect(service.getFingerprint('foo ssh-ed25519')).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each([
      ['key data that is not base64', 'ssh-ed25519 not-a-key!!'],
      ['truncated key data', ED25519_KEY.slice(0, 50)],
      ['key data of another type', `sk-ssh-ed25519@openssh.com ${ED25519_BODY}`],
    ])('rejects %s', async (_, key) => {
      await expect(service.getFingerprint(key)).rejects.toThrow(
        `The key data is not a valid ${key.split(' ')[0]} public key`,
      );
    });
  });

  describe('getSshKeyById (userId-scoped)', () => {
    it('queries scoped to the current userId and returns the key', async () => {
      const key = { id: 'k1', userId: CURRENT_USER_ID };
      mockPrisma.sshKeys.findUnique.mockResolvedValue(key);

      await expect(service.getSshKeyById('k1')).resolves.toBe(key);
      expect(mockPrisma.sshKeys.findUnique).toHaveBeenCalledWith({
        where: { id: 'k1', userId: CURRENT_USER_ID, dateDeleted: null },
      });
    });

    it('throws NotFoundException when no key matches the scoped lookup', async () => {
      mockPrisma.sshKeys.findUnique.mockResolvedValue(null);

      await expect(service.getSshKeyById('k1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('deleteSshKey (userId-scoped)', () => {
    it('soft-deletes atomically only when the active key belongs to the current user', async () => {
      mockPrisma.sshKeys.updateManyAndReturn.mockResolvedValue([
        { id: 'k1', name: 'workstation', userId: CURRENT_USER_ID, dateDeleted: new Date() },
      ]);

      await service.deleteSshKey('k1');
      expect(mockContext.requirePermission).toHaveBeenCalledWith('ssh-key', 'delete');
      expect(mockPrisma.sshKeys.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.sshKeys.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: 'k1', userId: CURRENT_USER_ID, dateDeleted: null },
        data: { dateDeleted: expect.any(Date) },
      });
      expect(mockEventLog.recordInTransaction).toHaveBeenCalledOnce();
    });

    it('throws NotFoundException and emits no audit event when no active key matches', async () => {
      mockPrisma.sshKeys.updateManyAndReturn.mockResolvedValue([]);

      await expect(service.deleteSshKey('k1')).rejects.toBeInstanceOf(NotFoundException);
      expect(mockEventLog.recordInTransaction).not.toHaveBeenCalled();
    });

    it('allows only one concurrent delete to succeed and emit an audit event', async () => {
      let deleted = false;
      mockPrisma.sshKeys.updateManyAndReturn.mockImplementation(async () => {
        if (deleted) return [];
        deleted = true;
        return [{ id: 'k1', name: 'workstation', userId: CURRENT_USER_ID, dateDeleted: new Date() }];
      });

      const results = await Promise.allSettled([service.deleteSshKey('k1'), service.deleteSshKey('k1')]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(NotFoundException);
      expect(mockEventLog.recordInTransaction).toHaveBeenCalledTimes(1);
    });
  });

  describe('getSshKeysByOrganizationId (org-member-scoped)', () => {
    it('only returns keys belonging to current-org members', async () => {
      mockPrisma.member.findMany.mockResolvedValue([{ userId: 'member-a' }, { userId: 'member-b' }]);
      const orgKeys = [{ id: 'k1', userId: 'member-a' }];
      mockPrisma.sshKeys.findMany.mockResolvedValue(orgKeys);

      await expect(service.getSshKeysByOrganizationId({})).resolves.toEqual(expect.objectContaining({ data: orgKeys }));

      expect(mockPrisma.member.findMany).toHaveBeenCalledWith({
        where: { organizationId: CURRENT_ORG_ID, deletedAt: null },
        select: { userId: true },
      });
      expect(mockPrisma.sshKeys.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: { in: ['member-a', 'member-b'] },
            dateDeleted: null,
          }),
        }),
      );
    });
  });

  describe('createSshKey', () => {
    it.each(FORMATTED_ED25519_KEYS)('stores the canonical key for %s input', async (_, key) => {
      mockPrisma.sshKeys.findFirst.mockResolvedValue(null);
      mockPrisma.sshKeys.create.mockResolvedValue({ id: 'created' });

      await service.createSshKey({ name: 'workstation', key });

      expect(mockPrisma.sshKeys.findFirst).toHaveBeenCalledWith({
        where: {
          fingerprint: ED25519_FP,
          userId: CURRENT_USER_ID,
          dateDeleted: null,
        },
      });
      expect(mockPrisma.sshKeys.create).toHaveBeenCalledWith({
        data: {
          user: { connect: { id: CURRENT_USER_ID } },
          name: 'workstation',
          key: ED25519_KEY,
          fingerprint: ED25519_FP,
          dateDeleted: null,
        },
      });
    });

    it('rejects a formatted key when an active legacy row has the same fingerprint', async () => {
      mockPrisma.sshKeys.findFirst.mockResolvedValue({
        id: 'legacy',
        key: `${ED25519_KEY} old-comment`,
        fingerprint: ED25519_FP,
      });

      await expect(service.createSshKey({ name: 'workstation', key: WRAPPED_ED25519_KEY })).rejects.toThrow(
        'SSH key already exists',
      );

      expect(mockPrisma.sshKeys.findFirst).toHaveBeenCalledWith({
        where: {
          fingerprint: ED25519_FP,
          userId: CURRENT_USER_ID,
          dateDeleted: null,
        },
      });
      expect(mockPrisma.sshKeys.create).not.toHaveBeenCalled();
    });

    it('locks the user inside the transaction before the duplicate check and the insert', async () => {
      mockPrisma.sshKeys.findFirst.mockResolvedValue(null);
      mockPrisma.sshKeys.create.mockResolvedValue({ id: 'created' });

      await service.createSshKey({ name: 'workstation', key: ED25519_KEY });

      expect(mockPrisma.$executeRaw).toHaveBeenCalledWith(
        expect.arrayContaining([expect.stringContaining('pg_advisory_xact_lock')]),
        sshKeyCreateLockKey(CURRENT_USER_ID),
      );
      const [transactionOrder] = mockPrisma.$transaction.mock.invocationCallOrder;
      const [lockOrder] = mockPrisma.$executeRaw.mock.invocationCallOrder;
      const [checkOrder] = mockPrisma.sshKeys.findFirst.mock.invocationCallOrder;
      const [insertOrder] = mockPrisma.sshKeys.create.mock.invocationCallOrder;
      expect(transactionOrder).toBeLessThan(lockOrder);
      expect(lockOrder).toBeLessThan(checkOrder);
      expect(checkOrder).toBeLessThan(insertOrder);
    });

    it('holds the lock while rejecting a duplicate', async () => {
      mockPrisma.sshKeys.findFirst.mockResolvedValue({ id: 'legacy', fingerprint: ED25519_FP });

      await expect(service.createSshKey({ name: 'workstation', key: ED25519_KEY })).rejects.toThrow(
        'SSH key already exists',
      );

      const [lockOrder] = mockPrisma.$executeRaw.mock.invocationCallOrder;
      const [checkOrder] = mockPrisma.sshKeys.findFirst.mock.invocationCallOrder;
      expect(lockOrder).toBeLessThan(checkOrder);
      expect(mockPrisma.sshKeys.create).not.toHaveBeenCalled();
    });

    it('requires ssh-key:create before touching the store', async () => {
      mockContext.requirePermission.mockImplementationOnce(() => {
        throw new Error('denied');
      });
      await expect(service.createSshKey({ name: 'n', key: ED25519_KEY })).rejects.toThrow('denied');
      expect(mockContext.requirePermission).toHaveBeenCalledWith('ssh-key', 'create');
      expect(mockPrisma.sshKeys.findFirst).not.toHaveBeenCalled();
    });
  });
});
