import type { CircuitType } from '@repo/api-client';
import type { CircuitTypeRecord } from '@repo/global-catalogs';

export class CircuitTypePresenter {
  static toResponse(record: CircuitTypeRecord, circuitCount: number): CircuitType {
    const data = record.data;
    return {
      id: data.id,
      name: data.name,
      slug: data.slug,
      color: data.color,
      description: data.description,
      circuitCount,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    };
  }
}
