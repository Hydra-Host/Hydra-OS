import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, conflictOnUniqueViolation, createActiveRecord } from '@repo/active-record';
import type { CircuitTerminationListQuery } from '@repo/api-client';
import { CableTerminationType, CircuitTerminationSide, type Prisma } from '@repo/database';
import { paginateQuery, type PaginatedResult } from '@repo/database/pagination';
import {
  CABLE_WRITE_RETRY_MESSAGE,
  circuitTerminationPaginationConfig,
  hasCableEnd,
  withCableEndLocks,
} from '@repo/device-domain';
import {
  CircuitSummaryRowSchema,
  circuitSummarySelect,
  NameSummaryRowSchema,
  nameSummarySelect,
} from 'src/common/summary-select';
import { z } from 'zod';

export const circuitTerminationInclude = {
  zone: { select: { ...nameSummarySelect, region: { select: nameSummarySelect } } },
  providerNetwork: { select: nameSummarySelect },
} as const;

export const CircuitTerminationPersistenceSchema = z.object({
  id: z.string(),
  termSide: z.nativeEnum(CircuitTerminationSide),
  portSpeed: z.number().nullable(),
  upstreamSpeed: z.number().nullable(),
  xconnectId: z.string().nullable(),
  description: z.string().nullable(),
  circuitId: z.string(),
  zoneId: z.string().nullable(),
  zone: NameSummaryRowSchema.extend({ region: NameSummaryRowSchema.nullable() }).nullable(),
  providerNetworkId: z.string().nullable(),
  providerNetwork: NameSummaryRowSchema.nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  deletedAt: z.date().nullable(),
});

const circuitTerminationWithCircuitInclude = {
  ...circuitTerminationInclude,
  circuit: { select: { ...circuitSummarySelect, provider: { select: nameSummarySelect } } },
} as const;

const CircuitTerminationWithCircuitRowSchema = CircuitTerminationPersistenceSchema.extend({
  circuit: CircuitSummaryRowSchema.extend({ provider: NameSummaryRowSchema }),
});
export type CircuitTerminationWithCircuitRow = z.infer<typeof CircuitTerminationWithCircuitRowSchema>;

interface TerminationEndpointInput {
  portSpeed?: number | null;
  upstreamSpeed?: number | null;
  xconnectId?: string | null;
  description?: string | null;
  zoneId?: string | null;
  providerNetworkId?: string | null;
}

export interface CreateCircuitTerminationInput extends TerminationEndpointInput {
  termSide: CircuitTerminationSide;
}

export type UpdateCircuitTerminationInput = TerminationEndpointInput;

const DUPLICATE_SIDE_MESSAGE = 'This circuit already has a termination on that side';

export class CircuitTerminationRecord extends createActiveRecord(
  CircuitTerminationPersistenceSchema,
  'circuitTermination',
  {
    tenantField: 'circuit.organizationId',
    include: circuitTerminationInclude,
    softDeleteField: 'deletedAt',
    actions: { read: 'network:read', create: 'network:create', update: 'network:update', delete: 'network:delete' },
  },
) {
  static async listPaginated(
    query: CircuitTerminationListQuery,
  ): Promise<PaginatedResult<CircuitTerminationWithCircuitRow>> {
    this.requireAction('read');
    return paginateQuery<CircuitTerminationWithCircuitRow>(
      this._paginationDelegate<CircuitTerminationWithCircuitRow>({ schema: CircuitTerminationWithCircuitRowSchema }),
      query,
      circuitTerminationPaginationConfig,
      { include: circuitTerminationWithCircuitInclude },
    );
  }

  static async findWithCircuitOrThrow(id: string): Promise<CircuitTerminationWithCircuitRow> {
    this.requireAction('read');
    const row = await this._delegate().findFirst({ where: { id }, include: circuitTerminationWithCircuitInclude });
    if (!row) {
      throw new NotFoundException('Circuit termination not found');
    }
    return CircuitTerminationWithCircuitRowSchema.parse(row);
  }

  // Scoped by circuit so a termination cannot be reached through a sibling circuit's URL.
  static async findInCircuitOrThrow(
    circuitId: string,
    id: string,
    tx?: Prisma.TransactionClient,
  ): Promise<CircuitTerminationRecord> {
    this.requireAction('read');
    const record = await this.findOne({ where: { id, circuitId } }, { tx });
    if (!record) {
      throw new NotFoundException('Circuit termination not found');
    }
    return record;
  }

  static async createInCircuit(
    circuitId: string,
    input: CreateCircuitTerminationInput,
  ): Promise<CircuitTerminationRecord> {
    this.requireAction('create');
    const orgId = requireOrganizationId();
    await assertParentCircuitReachable(circuitId, orgId);
    await assertEndpointReachable(input, orgId);

    const created = await conflictOnUniqueViolation(
      () =>
        this._unscopedDelegate().create({
          data: {
            circuitId,
            termSide: input.termSide,
            portSpeed: input.portSpeed ?? null,
            upstreamSpeed: input.upstreamSpeed ?? null,
            xconnectId: input.xconnectId ?? null,
            description: input.description ?? null,
            zoneId: input.zoneId ?? null,
            providerNetworkId: input.providerNetworkId ?? null,
          },
          include: circuitTerminationInclude,
        }),
      DUPLICATE_SIDE_MESSAGE,
    );
    return new this(created, 'persisted');
  }

  static async updateInCircuit(
    circuitId: string,
    id: string,
    input: UpdateCircuitTerminationInput,
  ): Promise<CircuitTerminationRecord> {
    this.requireAction('update');
    const existing = await this.findInCircuitOrThrow(circuitId, id);
    const zoneId = input.zoneId !== undefined ? input.zoneId : existing.data.zoneId;
    const providerNetworkId =
      input.providerNetworkId !== undefined ? input.providerNetworkId : existing.data.providerNetworkId;
    await assertEndpointReachable({ zoneId, providerNetworkId }, requireOrganizationId());
    if (
      providerNetworkId &&
      (await hasCableEnd(ActiveRecordRegistry.client, CableTerminationType.CIRCUIT_TERMINATION, [id]))
    ) {
      throw new BadRequestException('Circuit terminations attached to a provider network may not be cabled');
    }

    existing.set({
      portSpeed: input.portSpeed,
      upstreamSpeed: input.upstreamSpeed,
      xconnectId: input.xconnectId,
      description: input.description,
      zoneId,
      providerNetworkId,
    });
    await existing.save();
    return existing;
  }

  static async deleteInCircuit(circuitId: string, id: string): Promise<void> {
    this.requireAction('delete');
    await withCableEndLocks(
      ActiveRecordRegistry.client,
      [{ terminationType: CableTerminationType.CIRCUIT_TERMINATION, terminationId: id }],
      async (tx) => {
        const existing = await this.findInCircuitOrThrow(circuitId, id, tx);
        if (await hasCableEnd(tx, CableTerminationType.CIRCUIT_TERMINATION, [id])) {
          throw new ConflictException('Cannot delete a circuit termination with a cable attached');
        }
        await existing.delete({ tx });
      },
      () => new ConflictException(CABLE_WRITE_RETRY_MESSAGE),
    );
  }

  // The live (circuitId, termSide) index is not deferrable: Z is parked out of it with deletedAt while A moves.
  static async swapSides(circuitId: string): Promise<void> {
    this.requireAction('update');
    await assertParentCircuitReachable(circuitId, requireOrganizationId());
    await ActiveRecordRegistry.client.$transaction(async (tx) => {
      // The parent circuit row is locked first, so a concurrent swap waits and re-reads the sides it moved.
      const circuit = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Circuit" WHERE id = ${circuitId} FOR UPDATE
      `;
      if (circuit.length === 0) {
        throw new NotFoundException('Circuit not found');
      }
      const delegate = this._unscopedDelegate(tx);
      // A side soft deleted while this waits on its lock drops out here, so it is never parked and brought back.
      const rows = await tx.$queryRaw<{ id: string; termSide: CircuitTerminationSide }[]>`
        SELECT id, "termSide" FROM "CircuitTermination" WHERE "circuitId" = ${circuitId} AND "deletedAt" IS NULL
        ORDER BY id FOR UPDATE
      `;
      const a = rows.find((row) => row.termSide === CircuitTerminationSide.A);
      const z = rows.find((row) => row.termSide === CircuitTerminationSide.Z);
      if (!a || !z) {
        throw new ConflictException('Both an A and a Z termination are needed to swap sides');
      }
      await delegate.update({ where: { id: z.id }, data: { deletedAt: new Date() } });
      await delegate.update({ where: { id: a.id }, data: { termSide: CircuitTerminationSide.Z } });
      await delegate.update({ where: { id: z.id }, data: { termSide: CircuitTerminationSide.A, deletedAt: null } });
    });
  }
}

function requireOrganizationId(): string {
  const ctx = ActiveRecordRegistry.context;
  if (!ctx) {
    throw new BadRequestException('No active organization in request context');
  }
  return ctx.organizationId;
}

async function assertParentCircuitReachable(circuitId: string, callerOrgId: string): Promise<void> {
  const circuit = await ActiveRecordRegistry.client.circuit.findUnique({
    where: { id: circuitId, organizationId: callerOrgId },
    select: { id: true },
  });
  if (!circuit) {
    throw new NotFoundException('Circuit not found');
  }
}

async function assertEndpointReachable(
  input: Pick<TerminationEndpointInput, 'zoneId' | 'providerNetworkId'>,
  callerOrgId: string,
): Promise<void> {
  if (input.zoneId && input.providerNetworkId) {
    throw new BadRequestException('A termination ends in a zone or on a provider network, not both');
  }
  if (input.zoneId) {
    const zone = await ActiveRecordRegistry.client.zone.findUnique({
      where: { id: input.zoneId, organizationId: callerOrgId, deletedAt: null },
      select: { id: true },
    });
    if (!zone) {
      throw new NotFoundException('Zone not found');
    }
  }
  if (input.providerNetworkId) {
    const network = await ActiveRecordRegistry.client.providerNetwork.findUnique({
      where: { id: input.providerNetworkId },
      select: { id: true },
    });
    if (!network) {
      throw new NotFoundException('Provider network not found');
    }
  }
}
