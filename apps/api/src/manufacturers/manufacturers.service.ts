import { Injectable } from '@nestjs/common';
import type {
  CreateManufacturerRequest,
  Manufacturer,
  ManufacturerListQuery,
  ManufacturerListResponse,
  UpdateManufacturerRequest,
} from '@repo/api-client';
import { deviceModelCountsByManufacturer, ManufacturerRecord } from '@repo/global-catalogs';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ManufacturerPresenter } from './manufacturer.presenter';

@Injectable()
export class ManufacturersService {
  constructor(
    private readonly contextService: ContextService,
    private readonly prisma: PrismaClient,
  ) {}

  async list(query: ManufacturerListQuery): Promise<ManufacturerListResponse> {
    this.contextService.requirePermission('manufacturer', 'read');
    const page = await ManufacturerRecord.listPaginated(query);
    const counts = await this.modelCounts(page.data);
    return {
      ...page,
      data: page.data.map((record) => ManufacturerPresenter.toResponse(record, counts(record))),
    };
  }

  async findById(id: string): Promise<Manufacturer> {
    this.contextService.requirePermission('manufacturer', 'read');
    const record = await ManufacturerRecord.findByIdOrThrow(id);
    const counts = await this.modelCounts([record]);
    return ManufacturerPresenter.toResponse(record, counts(record));
  }

  async create(input: CreateManufacturerRequest): Promise<Manufacturer> {
    this.contextService.requirePermission('manufacturer', 'create');
    const record = await ManufacturerRecord.createOne(input);
    const counts = await this.modelCounts([record]);
    return ManufacturerPresenter.toResponse(record, counts(record));
  }

  async update(id: string, input: UpdateManufacturerRequest): Promise<Manufacturer> {
    this.contextService.requirePermission('manufacturer', 'update');
    const record = await ManufacturerRecord.updateById(id, input);
    const counts = await this.modelCounts([record]);
    return ManufacturerPresenter.toResponse(record, counts(record));
  }

  async delete(id: string): Promise<void> {
    this.contextService.requirePermission('manufacturer', 'delete');
    await ManufacturerRecord.deleteById(id);
  }

  private async modelCounts(records: ManufacturerRecord[]) {
    const countFor = await deviceModelCountsByManufacturer(
      this.prisma,
      records.map((record) => record.data.id),
    );
    return (record: ManufacturerRecord) => countFor(record.data.id);
  }
}
