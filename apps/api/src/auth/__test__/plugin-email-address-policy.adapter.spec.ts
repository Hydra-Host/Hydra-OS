// Proves the plugin policy adapter answers from the hub policy decision for the lead flow.
import { describe, expect, it, vi } from 'vitest';

import { PluginEmailAddressPolicyAdapter } from '../plugin-email-address-policy.adapter';

describe('PluginEmailAddressPolicyAdapter', () => {
  it('accepts an address the hub policy does not refuse', async () => {
    const refuses = vi.fn().mockResolvedValue(false);

    await expect(new PluginEmailAddressPolicyAdapter({ refuses }).check('a@example.com')).resolves.toBe(true);
    expect(refuses).toHaveBeenCalledWith('a@example.com', 'lead');
  });

  it('refuses an address the hub policy refuses', async () => {
    const refuses = vi.fn().mockResolvedValue(true);

    await expect(new PluginEmailAddressPolicyAdapter({ refuses }).check('a@burner.example')).resolves.toBe(false);
  });
});
