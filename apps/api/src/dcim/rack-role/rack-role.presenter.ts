import type { DcimRackRole } from '@repo/api-client';
import type { RackRoleRecord } from '@repo/global-catalogs';

export class RackRolePresenter {
  static toResponse(record: RackRoleRecord, rackCount: number): DcimRackRole {
    const data = record.data;
    return {
      id: data.id,
      name: data.name,
      slug: data.slug,
      color: data.color,
      description: data.description,
      rackCount,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    };
  }
}
