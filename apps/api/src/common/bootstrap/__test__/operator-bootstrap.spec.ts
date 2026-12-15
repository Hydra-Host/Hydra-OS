import { Logger } from '@nestjs/common';
import { Prisma, TenantType } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { composeEdition, STAND_IN_ID, StandInPolicyModule } from '../../../edition/__test__/policy-bindings.fixture';
import { PrismaClient } from '../../../prisma/prisma.client';
import { bootstrapInstanceOperator } from '../operator-bootstrap';

const ORG_ID = '11111111-1111-4111-8111-111111111111';

function recordingPrisma() {
  return { $transaction: vi.fn().mockRejectedValue(new Error('operator upsert reached')) };
}

function organizationPrisma(existing: { deletedAt: Date | null } | null) {
  return {
    organization: {
      findUnique: vi.fn().mockResolvedValue(existing),
      create: vi.fn().mockResolvedValue({ id: ORG_ID }),
      update: vi.fn().mockResolvedValue({ id: ORG_ID }),
    },
    $transaction: vi.fn().mockRejectedValue(new Error('operator upsert reached')),
  };
}

describe('bootstrapInstanceOperator under contract bindings', () => {
  beforeEach(() => {
    vi.stubEnv('BROKKR_SANDBOX', '');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('skips the organization when the bound policy denies designation and no operator id is set', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', '');
    const logs = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const prisma = organizationPrisma(null);
    const moduleRef = await composeEdition({
      provider: STAND_IN_ID,
      modules: [StandInPolicyModule],
      providers: [{ provide: PrismaClient, useValue: prisma }],
    });

    await bootstrapInstanceOperator(moduleRef);

    expect(prisma.organization.findUnique).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(logs).toHaveBeenCalledWith(expect.stringContaining('HYDRAOS_OPERATOR_ORG_ID is unset'));
  });

  it('leaves the operator organization to the sandbox seed when designation is denied', async () => {
    vi.stubEnv('BROKKR_SANDBOX', 'true');
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', ORG_ID);
    const logs = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const prisma = organizationPrisma(null);
    const moduleRef = await composeEdition({
      provider: STAND_IN_ID,
      modules: [StandInPolicyModule],
      providers: [{ provide: PrismaClient, useValue: prisma }],
    });

    await bootstrapInstanceOperator(moduleRef);

    expect(prisma.organization.findUnique).not.toHaveBeenCalled();
    expect(logs).toHaveBeenCalledWith(expect.stringContaining('sandbox seed creates the operator organization'));
  });

  it('creates an undesignated supply organization when the bound policy denies designation', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', ORG_ID);
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_NAME', 'Hydra Host');
    const logs = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const prisma = organizationPrisma(null);
    const moduleRef = await composeEdition({
      provider: STAND_IN_ID,
      modules: [StandInPolicyModule],
      providers: [{ provide: PrismaClient, useValue: prisma }],
    });

    await bootstrapInstanceOperator(moduleRef);

    expect(prisma.organization.create).toHaveBeenCalledWith({
      data: {
        id: ORG_ID,
        name: 'Hydra Host',
        tenantType: TenantType.SupplyCustomer,
        isInstanceOperator: false,
      },
    });
    expect(prisma.organization.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(logs).toHaveBeenCalledWith(
      `Operator policy denies designation (managed edition) — created operator organization "Hydra Host" (${ORG_ID})`,
    );
  });

  it('leaves a live organization unchanged when the bound policy denies designation', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', ORG_ID);
    const prisma = organizationPrisma({ deletedAt: null });
    const moduleRef = await composeEdition({
      provider: STAND_IN_ID,
      modules: [StandInPolicyModule],
      providers: [{ provide: PrismaClient, useValue: prisma }],
    });

    await bootstrapInstanceOperator(moduleRef);

    expect(prisma.organization.create).not.toHaveBeenCalled();
    expect(prisma.organization.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('restores a deleted operator organization without changing its designation', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', ORG_ID);
    const prisma = organizationPrisma({ deletedAt: new Date('2026-01-01T00:00:00.000Z') });
    const moduleRef = await composeEdition({
      provider: STAND_IN_ID,
      modules: [StandInPolicyModule],
      providers: [{ provide: PrismaClient, useValue: prisma }],
    });

    await bootstrapInstanceOperator(moduleRef);

    expect(prisma.organization.update).toHaveBeenCalledWith({
      where: { id: ORG_ID },
      data: { deletedAt: null },
    });
    expect(prisma.organization.create).not.toHaveBeenCalled();
  });

  it('treats a lost create race as the organization already being present', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', ORG_ID);
    const logs = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const prisma = organizationPrisma(null);
    prisma.organization.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' }),
    );
    const moduleRef = await composeEdition({
      provider: STAND_IN_ID,
      modules: [StandInPolicyModule],
      providers: [{ provide: PrismaClient, useValue: prisma }],
    });

    await bootstrapInstanceOperator(moduleRef);

    expect(logs).toHaveBeenCalledWith(
      `Operator policy denies designation (managed edition) — operator organization ${ORG_ID} is present`,
    );
  });

  it('rethrows a create failure that is not a unique violation', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', ORG_ID);
    const prisma = organizationPrisma(null);
    prisma.organization.create.mockRejectedValueOnce(new Error('database unavailable'));
    const moduleRef = await composeEdition({
      provider: STAND_IN_ID,
      modules: [StandInPolicyModule],
      providers: [{ provide: PrismaClient, useValue: prisma }],
    });

    await expect(bootstrapInstanceOperator(moduleRef)).rejects.toThrow('database unavailable');
  });

  it('throws and skips the operator upsert when the bound policy did not attach', async () => {
    const prisma = recordingPrisma();
    const moduleRef = await composeEdition({
      provider: STAND_IN_ID,
      providers: [{ provide: PrismaClient, useValue: prisma }],
    });

    await expect(bootstrapInstanceOperator(moduleRef)).rejects.toThrow('"hydraos/operator-policy/v1"');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('runs the operator upsert when the operator policy falls back to its owner', async () => {
    const prisma = recordingPrisma();
    const moduleRef = await composeEdition({
      provider: null,
      providers: [{ provide: PrismaClient, useValue: prisma }],
    });

    await expect(bootstrapInstanceOperator(moduleRef)).rejects.toThrow('operator upsert reached');
    expect(prisma.$transaction).toHaveBeenCalledOnce();
  });
});
