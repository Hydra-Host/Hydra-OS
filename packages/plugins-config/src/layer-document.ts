import { z } from 'zod';

import { hydraosConfigObject, rejectDuplicatePackages } from './hydraos-config.js';

export { DATABASE_LAYER_SPEC, PLUGIN_MANAGEMENT_VALUES, type PluginManagement } from './hydraos-config.js';

// strict, so a document with extends, $schema or management is an error and not a silent drop
export const pluginLayerDocumentSchema = hydraosConfigObject
  .pick({ plugins: true, bind: true, prefer: true, grants: true })
  .strict()
  .superRefine(rejectDuplicatePackages);

export type PluginLayerDocument = z.output<typeof pluginLayerDocumentSchema>;

export const pluginLayerSnapshotSchema = z
  .object({ revision: z.number().int().positive(), layer: pluginLayerDocumentSchema })
  .strict();

export type PluginLayerSnapshot = z.output<typeof pluginLayerSnapshotSchema>;

// written when no revision exists, so that each run of the snapshot step proves that the path is writable
export const pluginLayerSnapshotMarkerSchema = z.object({ revision: z.null() }).strict();

export type PluginLayerSnapshotMarker = z.output<typeof pluginLayerSnapshotMarkerSchema>;

export const pluginLayerSnapshotFileSchema = z.union([pluginLayerSnapshotSchema, pluginLayerSnapshotMarkerSchema]);

export type PluginLayerSnapshotFile = z.output<typeof pluginLayerSnapshotFileSchema>;

export const EMPTY_LAYER_DOCUMENT: PluginLayerDocument = { plugins: [], bind: {}, prefer: {}, grants: {} };
