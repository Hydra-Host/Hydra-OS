// Pins invalidDiscoverySegment against a hand-built config, including arch entries ARCH_SEGMENT_RE rejects.
import { describe, expect, it } from 'vitest';

import { invalidDiscoverySegment } from '../discovery-path.js';
import type { DiscoveryFileConfig } from '../discovery.config.js';

const config: DiscoveryFileConfig = {
  chunkSize: 1024,
  discoveryDownloadTimeout: 300,
  architectures: ['amd64', '..', 'x86_64/..', 'arm\\64', ''],
  flavors: ['full'],
};
const INVALID_ARCH = 'Invalid architecture. Supported: amd64, .., x86_64/.., arm\\64, ';

describe('invalidDiscoverySegment', () => {
  it('accepts a configured flavor and a configured arch that passes the segment check', () => {
    expect(invalidDiscoverySegment('full', 'amd64', config)).toBeNull();
  });

  it.each(['..', 'x86_64/..', 'arm\\64', ''])('rejects the configured but unsafe arch %j', (arch) => {
    expect(invalidDiscoverySegment('full', arch, config)).toBe(INVALID_ARCH);
  });

  it('rejects an arch missing from the configured list', () => {
    expect(invalidDiscoverySegment('full', 'arm64', config)).toBe(INVALID_ARCH);
  });

  it('checks the flavor before the arch', () => {
    expect(invalidDiscoverySegment('light', '..', config)).toBe('Invalid flavor. Supported: full');
  });
});
