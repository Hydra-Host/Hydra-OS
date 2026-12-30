import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { type CreateSshKeyRequest } from '@repo/api-client';
import { sshKeyFingerprint } from '@repo/crypto';
import { Prisma } from '@repo/database';
import { paginateArray, type PaginationQuery } from '@repo/database/pagination';
import { normalizeSshKey, parseSshPublicKey, sshKeyCreateLockKey } from '@repo/utils';
import { ContextService, type PermissionIntentHandle } from 'src/common/context/context.service';
import { EventLogService } from 'src/event-log/event-log.service';
import { PrismaClient } from 'src/prisma/prisma.client';

@Injectable()
export class SshKeysService {
  constructor(
    private readonly prismaService: PrismaClient,
    private readonly contextService: ContextService,
    private readonly eventLog: EventLogService,
  ) {}

  async getSshKeysByUserId(query: PaginationQuery) {
    this.contextService.requirePermission('ssh-key', 'read');
    const userId = this.contextService.userId;
    const keys = await this.prismaService.sshKeys.findMany({
      where: {
        userId,
        dateDeleted: null,
      },
    });
    return paginateArray(keys, query, { searchableFields: [] });
  }

  async getSshKeyById(id: string) {
    this.contextService.requirePermission('ssh-key', 'read');
    const userId = this.contextService.userId;
    const key = await this.prismaService.sshKeys.findUnique({
      where: {
        id,
        userId,
        dateDeleted: null,
      },
    });
    if (!key) {
      throw new NotFoundException('SSH key not found');
    }
    return key;
  }

  async getSshKeysByOrganizationId(query: PaginationQuery) {
    this.contextService.requirePermission('ssh-key', 'read');
    const organizationId = this.contextService.organizationId;
    const members = await this.prismaService.member.findMany({
      where: {
        organizationId,
        deletedAt: null,
      },
      select: {
        userId: true,
      },
    });
    const userIds = members.map((membership) => membership.userId);
    const keys = await this.prismaService.sshKeys.findMany({
      where: {
        userId: {
          in: userIds,
        },
        dateDeleted: null,
      },
      include: {
        user: {
          select: { firstName: true, lastName: true },
        },
      },
    });
    return paginateArray(keys, query, { searchableFields: [] });
  }

  async getManySshKeys(ids: string[], include?: Prisma.SshKeysInclude) {
    return this.prismaService.sshKeys.findMany({
      where: {
        id: {
          in: ids,
        },
        dateDeleted: null,
      },
      include,
    });
  }

  async getManySshKeysByUserIds(userIds: string[]) {
    return this.prismaService.sshKeys.findMany({
      where: {
        userId: {
          in: userIds,
        },
        dateDeleted: null,
      },
    });
  }

  async createSshKey(dto: CreateSshKeyRequest) {
    const handle = this.contextService.requirePermission('ssh-key', 'create');
    const userId = this.contextService.userId;
    const normalizedKey = normalizeSshKey(dto.key);
    const fingerprint = await this.getFingerprint(normalizedKey);

    const created = await this.prismaService.$transaction(async (tx) => {
      // Concurrent creates for one user must serialize here, or both pass the duplicate check below.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${sshKeyCreateLockKey(userId)}))`;

      const existingKey = await tx.sshKeys.findFirst({
        where: {
          fingerprint,
          userId,
          dateDeleted: null,
        },
      });

      if (existingKey) {
        throw new BadRequestException('SSH key already exists');
      }

      const key = await tx.sshKeys.create({
        data: {
          user: { connect: { id: userId } },
          name: dto.name,
          key: normalizedKey,
          fingerprint,
          dateDeleted: null,
        },
      });
      await this.emitKeyEvent(tx, {
        action: 'created',
        actionKey: 'ssh-key.created',
        targetId: key.id,
        targetLabel: key.name,
      });
      return key;
    });

    this.supersede(handle);
    return created;
  }

  async deleteSshKey(id: string) {
    const handle = this.contextService.requirePermission('ssh-key', 'delete');
    const userId = this.contextService.userId;
    const deleted = await this.prismaService.$transaction(async (tx) => {
      // Conditional UPDATE RETURNING closes the check-then-update TOCTOU so concurrent deletes cannot double-succeed or emit duplicate audit rows.
      const [key] = await tx.sshKeys.updateManyAndReturn({
        where: { id, userId, dateDeleted: null },
        data: { dateDeleted: new Date() },
      });
      if (!key) {
        throw new NotFoundException('SSH key not found');
      }
      await this.emitKeyEvent(tx, {
        action: 'deleted',
        actionKey: 'ssh-key.deleted',
        targetId: key.id,
        targetLabel: key.name,
      });
      return key;
    });

    this.supersede(handle);
    return deleted;
  }

  /** Never carries key material: the body is a credential and the fingerprint identifies it just as well. */
  private emitKeyEvent(
    tx: Prisma.TransactionClient,
    event: { action: string; actionKey: string; targetId: string; targetLabel: string },
  ): Promise<void> {
    return this.eventLog.recordInTransaction(tx, {
      organizationId: this.contextService.organizationId,
      tier: 'EVIDENCE',
      durability: 'ATOMIC',
      resource: 'ssh-key',
      action: event.action,
      actionKey: event.actionKey,
      ...this.contextService.actorFields(),
      ...this.contextService.requestFields(),
      targetId: event.targetId,
      targetLabel: event.targetLabel,
      outcome: 'SUCCEEDED',
      requestId: this.contextService.requestId ?? null,
    });
  }

  /** Called after the transaction resolves: a rollback leaves the handle pending so tier 2 records the failure. */
  private supersede(handle: PermissionIntentHandle | undefined): void {
    if (handle) {
      this.contextService.finalizeIntents([handle]);
    }
  }

  async getFingerprint(publicKey: string) {
    const parsed = parseSshPublicKey(publicKey);
    if ('problem' in parsed) {
      throw new BadRequestException(parsed.problem);
    }
    return sshKeyFingerprint(parsed.blob);
  }
}
