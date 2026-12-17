// @vitest-environment jsdom
// The app root redirects into the dashboard, so an unset DOCS_URL must still land on the docs site.
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('getDocsUrl', () => {
  afterEach(() => {
    delete window.__ENV__;
    vi.resetModules();
  });

  it('falls back to the hosted docs, not the app root, when DOCS_URL is unset', async () => {
    delete window.__ENV__;
    const { getDocsUrl } = await import('../runtime-config');
    expect(getDocsUrl()).toBe('https://brokkr.hydrahost.com/docs');
  });

  it('prefers the configured DOCS_URL', async () => {
    window.__ENV__ = { DOCS_URL: ' https://docs.example.test ' };
    const { getDocsUrl } = await import('../runtime-config');
    expect(getDocsUrl()).toBe('https://docs.example.test');
  });
});
