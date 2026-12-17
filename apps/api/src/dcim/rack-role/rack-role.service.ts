import { Injectable } from '@nestjs/common';
import type { DcimRackRoleListQuery, DcimRackRoleListResponse } from '@repo/api-client';
import { RackRoleRecord, type CreateRackRoleInput, type UpdateRackRoleInput } from '@repo/global-catalogs';
import { ContextService } from 'src/common/context/context.service';
import { RackRecord } from '../rack/rack.record';
import { RackRolePresenter } from './rack-role.presenter';

@Injectable()
export class RackRoleService {
  constructor(private readonly contextService: ContextService) {}

  async list(query: DcimRackRoleListQuery): Promise<DcimRackRoleListResponse> {
    // Rack roles have no permission of their own: reads keep the dcim:read gate, writes are operator-only.
    RackRecord.requireAction('read');
    const result = await RackRoleRecord.listPaginated(query);
    const rackCounts = await RackRecord.countByRoleIds(result.data.map((record) => record.data.id));
    return {
      ...result,
      data: result.data.map((record) => RackRolePresenter.toResponse(record, rackCounts.get(record.data.id) ?? 0)),
    };
  }

  async findById(id: string) {
    RackRecord.requireAction('read');
    const record = await RackRoleRecord.findByIdOrThrow(id);
    return this.present(record);
  }

  async create(input: CreateRackRoleInput) {
    this.contextService.requireInstanceOperator();
    const record = await RackRoleRecord.createOne(input);
    return this.present(record);
  }

  async update(id: string, input: UpdateRackRoleInput) {
    this.contextService.requireInstanceOperator();
    const record = await RackRoleRecord.updateById(id, input);
    return this.present(record);
  }

  async delete(id: string) {
    this.contextService.requireInstanceOperator();
    await RackRoleRecord.deleteById(id);
  }

  private async present(record: RackRoleRecord) {
    const counts = await RackRecord.countByRoleIds([record.data.id]);
    return RackRolePresenter.toResponse(record, counts.get(record.data.id) ?? 0);
  }
}
