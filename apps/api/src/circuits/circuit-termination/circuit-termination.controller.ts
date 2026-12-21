import { Controller, UseGuards } from '@nestjs/common';
import { contract } from '@repo/api-client';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';
import { SupplyOrganizationGuard } from 'src/auth/guards/supply-organization.guard';
import { AuditAction } from 'src/event-log/audit-action.decorator';
import { CircuitTerminationService } from './circuit-termination.service';

@UseGuards(SupplyOrganizationGuard)
@Controller()
export class CircuitTerminationController {
  constructor(private readonly service: CircuitTerminationService) {}

  @TsRestHandler(contract.listCircuitTerminations)
  async list() {
    return tsRestHandler(contract.listCircuitTerminations, async ({ query }) => ({
      status: 200,
      body: await this.service.list(query),
    }));
  }

  @TsRestHandler(contract.getCircuitTermination)
  async getById() {
    return tsRestHandler(contract.getCircuitTermination, async ({ params }) => ({
      status: 200,
      body: await this.service.findById(params.id),
    }));
  }

  @AuditAction({ actionKey: 'circuit-termination.created', resource: 'circuit-termination', action: 'create' })
  @TsRestHandler(contract.createCircuitTermination)
  async create() {
    return tsRestHandler(contract.createCircuitTermination, async ({ params, body }) => ({
      status: 201,
      body: await this.service.create(params.circuitId, body),
    }));
  }

  @AuditAction({ actionKey: 'circuit-termination.updated', resource: 'circuit-termination', action: 'update' })
  @TsRestHandler(contract.updateCircuitTermination)
  async update() {
    return tsRestHandler(contract.updateCircuitTermination, async ({ params, body }) => ({
      status: 200,
      body: await this.service.update(params.circuitId, params.terminationId, body),
    }));
  }

  @AuditAction({ actionKey: 'circuit-termination.deleted', resource: 'circuit-termination', action: 'delete' })
  @TsRestHandler(contract.deleteCircuitTermination)
  async delete() {
    return tsRestHandler(contract.deleteCircuitTermination, async ({ params }) => {
      await this.service.delete(params.circuitId, params.terminationId);
      return { status: 204 as const, body: undefined };
    });
  }
}
