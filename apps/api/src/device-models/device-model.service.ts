import { Inject, Injectable } from '@nestjs/common';
import type {
  CreateDeviceModelRequest,
  DeviceModel,
  DeviceModelDetail,
  DeviceModelListQuery,
  DeviceModelListResponse,
  UpdateDeviceModelRequest,
} from '@repo/api-client';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { ContextService } from 'src/common/context/context.service';
import { DeviceModelPresenter } from './device-model.presenter';
import { DeviceModelRecord } from './device-model.record';

@Injectable()
export class DeviceModelService {
  constructor(
    @Inject(ContextService) private readonly contextService: Pick<ContextService, 'requirePermission'>,
    private readonly deviceTelemetrySync: DeviceTelemetrySync,
  ) {}

  async list(query: DeviceModelListQuery): Promise<DeviceModelListResponse> {
    this.contextService.requirePermission('device-model', 'read');
    const page = await DeviceModelRecord.listPaginated(query);
    return { ...page, data: page.data.map((record) => DeviceModelPresenter.toResponse(record)) };
  }

  async findById(id: string): Promise<DeviceModelDetail> {
    this.contextService.requirePermission('device-model', 'read');
    const [record, devicesByRole] = await Promise.all([
      DeviceModelRecord.findByIdOrThrow(id),
      DeviceModelRecord.devicesByRole(id),
    ]);
    return DeviceModelPresenter.toDetail(record, devicesByRole);
  }

  async create(input: CreateDeviceModelRequest): Promise<DeviceModel> {
    this.contextService.requirePermission('device-model', 'create');
    return DeviceModelPresenter.toResponse(await DeviceModelRecord.createOne(input));
  }

  async update(id: string, input: UpdateDeviceModelRequest): Promise<DeviceModel> {
    this.contextService.requirePermission('device-model', 'update');
    const updated = DeviceModelPresenter.toResponse(await DeviceModelRecord.updateById(id, input));
    await this.deviceTelemetrySync.markModelDirty(id);
    return updated;
  }

  async delete(id: string): Promise<void> {
    this.contextService.requirePermission('device-model', 'delete');
    await this.deviceTelemetrySync.deleteModel(id, () => DeviceModelRecord.deleteById(id));
  }
}
