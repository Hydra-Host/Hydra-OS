import { Injectable } from '@nestjs/common';
import type { CircuitTypeListQuery, CircuitTypeListResponse } from '@repo/api-client';
import { CircuitTypeRecord, type CreateCircuitTypeInput, type UpdateCircuitTypeInput } from '@repo/global-catalogs';
import { ContextService } from 'src/common/context/context.service';
import { CircuitRecord } from '../circuit/circuit.record';
import { CircuitTypePresenter } from './circuit-type.presenter';

@Injectable()
export class CircuitTypeService {
  constructor(private readonly contextService: ContextService) {}

  async list(query: CircuitTypeListQuery): Promise<CircuitTypeListResponse> {
    // Circuit types have no permission of their own: reads keep the network:read gate, writes are operator-only.
    CircuitRecord.requireAction('read');
    const result = await CircuitTypeRecord.listPaginated(query);
    const circuitCounts = await CircuitRecord.countByCircuitTypeIds(result.data.map((record) => record.data.id));
    return {
      ...result,
      data: result.data.map((record) =>
        CircuitTypePresenter.toResponse(record, circuitCounts.get(record.data.id) ?? 0),
      ),
    };
  }

  async findById(id: string) {
    CircuitRecord.requireAction('read');
    const record = await CircuitTypeRecord.findByIdOrThrow(id);
    return this.present(record);
  }

  async create(input: CreateCircuitTypeInput) {
    this.contextService.requireInstanceOperator();
    const record = await CircuitTypeRecord.createOne(input);
    return this.present(record);
  }

  async update(id: string, input: UpdateCircuitTypeInput) {
    this.contextService.requireInstanceOperator();
    const record = await CircuitTypeRecord.updateById(id, input);
    return this.present(record);
  }

  async delete(id: string) {
    this.contextService.requireInstanceOperator();
    await CircuitTypeRecord.deleteById(id);
  }

  private async present(record: CircuitTypeRecord) {
    const counts = await CircuitRecord.countByCircuitTypeIds([record.data.id]);
    return CircuitTypePresenter.toResponse(record, counts.get(record.data.id) ?? 0);
  }
}
