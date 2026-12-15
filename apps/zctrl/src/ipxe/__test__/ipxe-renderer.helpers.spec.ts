// Pins archSlug: only the four known buildarch spellings map to a slug; prototype keys and anything else map to null.
import { describe, expect, it } from 'vitest';

import { archSlug } from '../ipxe-renderer.helpers';

describe('archSlug', () => {
  it.each([
    ['x86_64', 'amd64'],
    ['amd64', 'amd64'],
    ['arm64', 'arm64'],
    ['aarch64', 'arm64'],
  ])('maps %s to %s', (buildarch, slug) => {
    expect(archSlug(buildarch)).toBe(slug);
  });

  it.each(['toString', '__proto__', 'constructor', 'hasOwnProperty', 'i386', ''])('maps %j to null', (buildarch) => {
    expect(archSlug(buildarch)).toBeNull();
  });

  it.each([null, undefined])('maps %j to null', (buildarch) => {
    expect(archSlug(buildarch)).toBeNull();
  });
});
