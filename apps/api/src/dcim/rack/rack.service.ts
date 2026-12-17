import { Injectable } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import type {
  DcimRack,
  DcimRackDetail,
  DcimRackListQuery,
  DcimRackListResponse,
  RackElevation,
  RackableDeviceListResponse,
} from '@repo/api-client';
import { RackFace, TagObjectType } from '@repo/database';
import { rackOccupancy } from '@repo/device-domain';
import { RackRoleRecord } from '@repo/global-catalogs';
import { TagAssignmentRepository } from '@repo/tags';
import { RackPresenter } from './rack.presenter';
import { CreateRackInput, RackRecord, UpdateRackInput } from './rack.record';

@Injectable()
export class RackService {
  constructor(private readonly tagAssignments: TagAssignmentRepository) {}

  async list(query: DcimRackListQuery): Promise<DcimRackListResponse> {
    const result = await RackRecord.listPaginated(query);
    return { ...result, data: await this.presentAll(result.data) };
  }

  async findById(id: string): Promise<DcimRackDetail> {
    const record = await RackRecord.findByIdOrThrow(id);
    const [rack, siblings, unrackedInZone] = await Promise.all([
      this.present(record),
      record.siblings(),
      RackRecord.unrackedInZone(record.data.zoneId),
    ]);
    return { ...rack, siblings, unrackedInZone };
  }

  async getElevation(id: string, face?: RackFace): Promise<RackElevation> {
    return RackRecord.getElevation(id, face);
  }

  async listRackableDevices(id: string, search?: string): Promise<RackableDeviceListResponse> {
    return { data: await RackRecord.rackableDevices(id, search) };
  }

  async create(input: CreateRackInput): Promise<DcimRack> {
    await assertRackRoleExists(input.roleId);
    return this.present(await RackRecord.create(input));
  }

  async update(id: string, input: UpdateRackInput): Promise<DcimRack> {
    await assertRackRoleExists(input.roleId);
    return this.present(await RackRecord.updateById(id, input));
  }

  async delete(id: string) {
    await RackRecord.deleteById(id);
  }

  private async present(record: RackRecord): Promise<DcimRack> {
    const [rack] = await this.presentAll([record]);
    return rack;
  }

  private async presentAll(records: RackRecord[]): Promise<DcimRack[]> {
    const racks = records.map((record) => record.geometry);
    const [tags, occupancyFor] = await Promise.all([
      this.tagAssignments.tagsByObject(
        TagObjectType.RACK,
        racks.map((rack) => rack.id),
      ),
      rackOccupancy(ActiveRecordRegistry.client, racks),
    ]);
    return records.map((record) =>
      RackPresenter.toResponse(record, tags.get(record.data.id) ?? [], occupancyFor(record.data.id)),
    );
  }
}

async function assertRackRoleExists(roleId: string | null | undefined): Promise<void> {
  if (roleId) {
    RackRecord.requireAction('read');
    await RackRoleRecord.findByIdOrThrow(roleId);
  }
}
