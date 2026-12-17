import type { Provider } from '@repo/api-client';
import type { ProviderRecord } from '@repo/global-catalogs';

export class ProviderPresenter {
  static toResponse(record: ProviderRecord, counts: { circuitCount: number; networkCount: number }): Provider {
    const data = record.data;
    return {
      id: data.id,
      name: data.name,
      slug: data.slug,
      description: data.description,
      comments: data.comments,
      circuitCount: counts.circuitCount,
      networkCount: counts.networkCount,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    };
  }
}
