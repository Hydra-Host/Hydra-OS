// @vitest-environment jsdom
import { isRedirect } from '@tanstack/react-router';

// loadGate resets modules per test; one import here, outside any timeout, caches the route's transform.
await import('./route');

async function loadGate() {
  vi.resetModules();
  const { assertStacksEnabled } = await import('./route');
  return assertStacksEnabled;
}

function thrownBy(fn: () => void): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('assertStacksEnabled', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('VITE_STACKS_ENABLED', '');
    window.__ENV__ = undefined;
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    window.__ENV__ = undefined;
  });

  it('redirects to the dashboard when neither the runtime nor the dev flag is on', async () => {
    const assertStacksEnabled = await loadGate();
    const thrown = thrownBy(assertStacksEnabled);
    expect(isRedirect(thrown)).toBe(true);
    if (!isRedirect(thrown)) return;
    expect(thrown.options.to).toBe('/dashboard');
    expect(thrown.options.replace).toBe(true);
  });

  it('redirects when the runtime flag is set to anything other than "true"', async () => {
    window.__ENV__ = { STACKS_ENABLED: '' };
    const assertStacksEnabled = await loadGate();
    expect(isRedirect(thrownBy(assertStacksEnabled))).toBe(true);
  });

  it('allows the route when the hub writes STACKS_ENABLED=true into env-config.js', async () => {
    window.__ENV__ = { STACKS_ENABLED: 'true' };
    const assertStacksEnabled = await loadGate();
    expect(thrownBy(assertStacksEnabled)).toBeUndefined();
  });

  it('allows the route under the VITE_STACKS_ENABLED dev-server override', async () => {
    vi.stubEnv('VITE_STACKS_ENABLED', 'true');
    const assertStacksEnabled = await loadGate();
    expect(thrownBy(assertStacksEnabled)).toBeUndefined();
  });
});
