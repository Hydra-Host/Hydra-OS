import { Injectable, NotFoundException } from '@nestjs/common';
import type { Circuit, CircuitListQuery, CircuitListResponse } from '@repo/api-client';
import { CableTerminationType, TagObjectType } from '@repo/database';
import { CircuitTypeRecord, ProviderRecord } from '@repo/global-catalogs';
import { TagAssignmentRepository } from '@repo/tags';
import { ConnectedEndpointService } from 'src/dcim/connected-endpoint/connected-endpoint.service';
import { CircuitTerminationRecord } from '../circuit-termination/circuit-termination.record';
import { CircuitPresenter } from './circuit.presenter';
import { CircuitRecord, CreateCircuitInput, UpdateCircuitInput } from './circuit.record';

@Injectable()
export class CircuitService {
  constructor(
    private readonly tagAssignments: TagAssignmentRepository,
    private readonly connectedEndpoints: ConnectedEndpointService,
  ) {}

  async list(query: CircuitListQuery): Promise<CircuitListResponse> {
    const result = await CircuitRecord.listPaginated(query);
    return { ...result, data: await this.presentAll(result.data) };
  }

  async findById(id: string): Promise<Circuit> {
    return this.present(await CircuitRecord.findByIdOrThrow(id));
  }

  async create(input: CreateCircuitInput): Promise<Circuit> {
    await assertCircuitFkRefsExist(input.providerId, input.circuitTypeId);
    return this.present(await CircuitRecord.create(input));
  }

  async update(id: string, input: UpdateCircuitInput): Promise<Circuit> {
    return this.present(await CircuitRecord.updateById(id, input));
  }

  async delete(id: string) {
    await CircuitRecord.deleteById(id);
  }

  async swapTerminations(id: string): Promise<Circuit> {
    await CircuitTerminationRecord.swapSides(id);
    return this.findById(id);
  }

  private async present(record: CircuitRecord): Promise<Circuit> {
    const [circuit] = await this.presentAll([record]);
    return circuit;
  }

  private async presentAll(records: CircuitRecord[]): Promise<Circuit[]> {
    const [tags, connectionOf] = await Promise.all([
      this.tagAssignments.tagsByObject(
        TagObjectType.CIRCUIT,
        records.map((record) => record.data.id),
      ),
      this.connectedEndpoints.forPorts(
        CableTerminationType.CIRCUIT_TERMINATION,
        records.flatMap((record) => record.data.terminations.map((termination) => termination.id)),
      ),
    ]);
    return records.map((record) => CircuitPresenter.toResponse(record, tags.get(record.data.id) ?? [], connectionOf));
  }
}

// Lives here, not on CircuitRecord: the provider record counts circuits through CircuitRecord.scopedWhere(), so a
// record-level import would close a module cycle.
async function assertCircuitFkRefsExist(providerId: string, circuitTypeId: string): Promise<void> {
  if (!(await ProviderRecord.findByIdUnscoped(providerId))) {
    throw new NotFoundException('Provider not found');
  }
  if (!(await CircuitTypeRecord.findByIdUnscoped(circuitTypeId))) {
    throw new NotFoundException('Circuit type not found');
  }
}
