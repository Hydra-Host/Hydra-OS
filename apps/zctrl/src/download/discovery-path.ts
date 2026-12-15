import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { ARCH_SEGMENT_RE, type DiscoveryFileConfig } from './discovery.config.js';

export interface DiscoveryRequestPath {
  safeFilename: string;
  relativePath: string;
}

export function discoveryRequestPath(flavor: string, arch: string, filename: string): DiscoveryRequestPath {
  const safeFilename = basename(filename);
  return { safeFilename, relativePath: `${flavor}/${arch}/${safeFilename}` };
}

// flavor and arch lists must come from the same env source as the sync side, else a freshly-synced tree would 400
export function invalidDiscoverySegment(flavor: string, arch: string, fileConfig: DiscoveryFileConfig): string | null {
  const supportedFlavors = fileConfig.flavors;
  if (!supportedFlavors.some((supported) => supported === flavor)) {
    return `Invalid flavor. Supported: ${supportedFlavors.join(', ')}`;
  }
  const supportedArches = fileConfig.architectures;
  if (!ARCH_SEGMENT_RE.test(arch) || !supportedArches.includes(arch)) {
    return `Invalid architecture. Supported: ${supportedArches.join(', ')}`;
  }
  return null;
}

export function discoveryFilePath(discoveryDir: string, flavor: string, arch: string, safeFilename: string): string {
  return join(discoveryDir, flavor, arch, safeFilename);
}

export async function fileExists(filePath: string): Promise<boolean> {
  return stat(filePath).then(
    () => true,
    () => false,
  );
}
