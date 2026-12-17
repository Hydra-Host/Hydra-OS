import type { Manufacturer } from '@repo/api-client';
import type { ManufacturerRecord } from '@repo/global-catalogs';

export class ManufacturerPresenter {
  static toResponse(record: ManufacturerRecord, deviceModelCount: number): Manufacturer {
    const data = record.data;
    return {
      id: data.id,
      name: data.name,
      slug: data.slug,
      description: data.description,
      deviceModelCount,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    };
  }
}
