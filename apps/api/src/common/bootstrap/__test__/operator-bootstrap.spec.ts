import { Logger } from '@nestjs/common';
import { OrganizationMembershipRole, Prisma, TenantType } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { composeEdition, STAND_IN_ID, StandInPolicyModule } from '../../../edition/__test__/policy-bindings.fixture';
import { PrismaClient } from '../../../prisma/prisma.client';
import { bootstrapInstanceOperator } from '../operator-bootstrap';
import { seedAccount } from '../seed-account';

vi.mock('../seed-account', () => ({ seedAccount: vi.fn() }));

const ORG_ID = '11111111-1111-4111-8111-111111111111';

function recordingPrisma() {
  return {
    member: { findFirst: vi.fn().mockResolvedValue(null) },
    $transaction: vi.fn().mockRejectedValue(new Error('operator upsert reached')),
  };
}

function designationPrisma(member: { organizationId: string } | null) {
  const tx = {
    organization: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      upsert: vi.fn().mockResolvedValue({ id: ORG_ID }),
    },
  };
  return {
    tx,
    member: { findFirst: vi.fn().mockResolvedValue(member) },
    $transaction: vi.fn((run: (client: typeof tx) => Promise<unknown>) => run(tx)),
  };
}

async function designate(prisma: ReturnType<typeof designationPrisma>) {
  const moduleRef = await composeEdition({
    provider: null,
    providers: [{ provide: PrismaClient, useValue: prisma }],
  });
  await bootstrapInstanceOperator(moduleRef);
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

describe('bootstrapInstanceOperator default operator login', () => {
  beforeEach(() => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', ORG_ID);
    vi.stubEnv('HYDRAOS_OPERATOR_EMAIL', '');
    vi.stubEnv('HYDRAOS_OPERATOR_PASSWORD', '');
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.mocked(seedAccount).mockReset();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('creates the hydraos default Owner on an empty operator organization', async () => {
    const prisma = designationPrisma(null);

    await designate(prisma);

    expect(seedAccount).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        email: 'admin@hydraos.local',
        password: 'hydraos',
        organizationId: ORG_ID,
        role: OrganizationMembershipRole.Owner,
      }),
    );
  });

  it('looks for a live member of the current or the previous operator organization before designating', async () => {
    const prisma = designationPrisma(null);

    await designate(prisma);

    expect(prisma.member.findFirst).toHaveBeenCalledWith({
      where: { deletedAt: null, organization: { OR: [{ isInstanceOperator: true }, { id: ORG_ID }] } },
      select: { organizationId: true },
    });
    expect(prisma.member.findFirst.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.$transaction.mock.invocationCallOrder[0],
    );
  });

  it('creates no default Owner when an operator organization already has a member', async () => {
    const prisma = designationPrisma({ organizationId: ORG_ID });

    await designate(prisma);

    expect(seedAccount).not.toHaveBeenCalled();
    expect(prisma.tx.organization.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ORG_ID }, update: { isInstanceOperator: true } }),
    );
  });

  it('creates no default Owner and names the previous operator organization when only it has a member', async () => {
    const logs = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const prisma = designationPrisma({ organizationId: 'previous-operator-org' });

    await designate(prisma);

    expect(seedAccount).not.toHaveBeenCalled();
    expect(logs).toHaveBeenCalledWith(expect.stringContaining('operator org previous-operator-org has a member'));
  });

  it('still ensures the configured operator when HYDRAOS_OPERATOR_EMAIL is set', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_EMAIL', 'ops@acme.example');
    vi.stubEnv('HYDRAOS_OPERATOR_PASSWORD', 'a-strong-secret');
    const prisma = designationPrisma({ organizationId: ORG_ID });

    await designate(prisma);

    expect(seedAccount).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ email: 'ops@acme.example', password: 'a-strong-secret' }),
    );
  });
});
