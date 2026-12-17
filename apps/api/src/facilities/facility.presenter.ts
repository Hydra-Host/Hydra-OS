import type { Facility, FacilityDetail, SupportContact } from '@repo/api-client';
import type { FacilityChildCounts, FacilityRecord } from '@repo/global-catalogs';

export class FacilityPresenter {
  static toResponse(record: FacilityRecord, counts: FacilityChildCounts): Facility {
    const data = record.data;
    return {
      id: data.id,
      name: data.name,
      operator: data.operator,
      website: data.website,
      notes: data.notes,
      colocationCount: counts.colocations,
      contactCount: counts.contacts,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    };
  }

  static toDetailResponse(
    record: FacilityRecord,
    counts: FacilityChildCounts,
    contacts: SupportContact[],
  ): FacilityDetail {
    return { ...this.toResponse(record, counts), contacts };
  }
}
