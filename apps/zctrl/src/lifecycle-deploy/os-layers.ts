import { isRecord } from '@repo/utils';

import { sortedKeysRepr, SUPPORTED_DECOMPRESSORS } from './https-layer.service.js';
import type { OsLayer } from './image-source-builder.js';

const SHA256_RE = /^[0-9a-f]{64}$/;

export function parseOsLayers(value: unknown): OsLayer[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) {
    throw new Error('os_layers must be a list');
  }

  for (let i = 0; i < value.length; i += 1) {
    const entry: unknown = value[i];
    if (!isRecord(entry)) {
      throw new Error(`os_layers[${i}] must be a dict`);
    }
    for (const key of ['layer', 'sha256', 'compression', 'stack_position']) {
      if (!(key in entry)) {
        throw new Error(`os_layers[${i}] missing required key '${key}'`);
      }
    }
    const layer = entry['layer'];
    if (typeof layer !== 'string' || layer === '') {
      throw new Error(`os_layers[${i}].layer must be a non-empty string`);
    }
    const sha256 = entry['sha256'];
    if (typeof sha256 !== 'string' || sha256 === '') {
      throw new Error(`os_layers[${i}].sha256 must be a non-empty string`);
    }
    if (!SHA256_RE.test(sha256)) {
      throw new Error(`os_layers[${i}].sha256 must be 64 lowercase hex chars (got '${sha256}')`);
    }
    const compression = entry['compression'];
    if (typeof compression !== 'string' || !Object.hasOwn(SUPPORTED_DECOMPRESSORS, compression)) {
      throw new Error(`os_layers[${i}].compression must be one of ${sortedKeysRepr(SUPPORTED_DECOMPRESSORS)}`);
    }
    const stackPosition = entry['stack_position'];
    if (typeof stackPosition !== 'number' || !Number.isInteger(stackPosition)) {
      throw new Error(`os_layers[${i}].stack_position must be an int`);
    }
  }
  return value as OsLayer[];
}
