import type { Colocation, ColocationDetail, SupportContact } from '@repo/api-client';
import type { ColocationRecord } from '@repo/global-catalogs';

export class ColocationPresenter {
  static toResponse(record: ColocationRecord, zoneCount: number, contactCount: number): Colocation {
    const data = record.data;
    return {
      id: data.id,
      name: data.name,
      notes: data.notes,
      facility: { id: data.facility.id, name: data.facility.name },
      zoneCount,
      contactCount,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    };
  }

  static toDetailResponse(
    record: ColocationRecord,
    zoneCount: number,
    contactCount: number,
    contacts: SupportContact[],
  ): ColocationDetail {
    return { ...this.toResponse(record, zoneCount, contactCount), contacts };
  }
}
