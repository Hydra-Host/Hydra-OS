// proves that loading ContextService does not load the plugin registry: several hundred spec files reach the
// service, and assembling the registry costs each of them about 200 ms of import time.
import { expect, it, vi } from 'vitest';

const registryLoaded = vi.hoisted(() => vi.fn());

vi.mock('@hydrahost/plugins-config', () => {
  registryLoaded();
  return { default: [] };
});

it('loads ContextService without the plugin registry', async () => {
  const { ContextService } = await import('../context.service');

  expect(ContextService).toBeTypeOf('function');
  expect(registryLoaded).not.toHaveBeenCalled();
});
