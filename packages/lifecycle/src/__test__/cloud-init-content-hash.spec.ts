import { describe, expect, it } from 'vitest';
import { hashCloudInitContent } from '../cloud-init-content-hash';

describe('hashCloudInitContent', () => {
  it('returns the sha256 hex digest of the content', () => {
    expect(hashCloudInitContent('hostname: h')).toBe('007aad7efc4e60281c5ddabc9e5f7c15fa9a2fb10d7b4418ecc32b60307d102a');
  });

  it('differs for different content and is stable for equal content', () => {
    expect(hashCloudInitContent('a')).not.toBe(hashCloudInitContent('b'));
    expect(hashCloudInitContent('a')).toBe(hashCloudInitContent('a'));
  });
});
