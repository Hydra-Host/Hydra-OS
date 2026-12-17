import { GeoJsonMultiPolygonSchema, type DcimRegion } from '@repo/api-client';
import type { RegionRecord } from '@repo/global-catalogs';

export class RegionPresenter {
  static toResponse(record: RegionRecord, zoneCount: number, onInvalidBoundary: () => void): DcimRegion {
    const data = record.data;
    const boundary = GeoJsonMultiPolygonSchema.safeParse(data.boundary);
    if (!boundary.success) onInvalidBoundary();
    return {
      id: data.id,
      name: data.name,
      slug: data.slug,
      description: data.description,
      color: data.color,
      centroidLat: data.centroidLat,
      centroidLng: data.centroidLng,
      priority: data.priority,
      boundary: boundary.success ? boundary.data : { type: 'MultiPolygon', coordinates: [] },
      zoneCount,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    };
  }
}
