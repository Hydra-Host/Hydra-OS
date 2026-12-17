import type { LoggerPort } from '@repo/utils';

import { getLogger } from '../logger/logger.service';

import {
  buildStorageConfig,
  CurtinCompiler,
  type CreateCurtinServiceOptions,
  type CurtinServiceOptions,
  type StorageConfig,
} from './curtin/curtin.service.js';

export {
  computeLegacyPartitionGeometry,
  computeUefiPartitionGeometry,
  CurtinServiceError,
  DiskGroup,
  normalizeMdName,
  splitIntoInnerGroups,
  StorageConfig,
  StorageConfigError,
  StorageCounters,
  StorageLayoutError,
} from './curtin/curtin.service.js';
export type {
  CreateCurtinServiceOptions,
  CurtinServiceOptions,
  CurtinStorageEntry,
  DiskGroupInit,
  EncryptedVolume,
  StorageConfigInit,
} from './curtin/curtin.service.js';

// getLogger() per call, never cached: resetLoggerForTests() replaces the singleton.
const curtinAppLogger: LoggerPort = {
  debug: (message, fields) => void getLogger().debug(message, fields),
  info: (message, fields) => void getLogger().info(message, fields),
  warn: (message, fields) => void getLogger().warning(message, fields),
  error: (message, fields) => void getLogger().error(message, fields),
};

export class CurtinService extends CurtinCompiler {
  constructor(config: StorageConfig, options: Omit<CurtinServiceOptions, 'logger'> = {}) {
    super(config, { ...options, logger: curtinAppLogger });
  }
}

export async function createCurtinService(
  targetDir: string,
  diskGroups: readonly Record<string, unknown>[],
  options: CreateCurtinServiceOptions = {},
): Promise<CurtinService> {
  const config = buildStorageConfig(targetDir, diskGroups, options);
  return new CurtinService(config, { vgNames: options.vgNames, mdNames: options.mdNames });
}
