// Proves: /bgp/prefix-list-rules lists every rule, and an old bookmarked rule URL redirects to that list.
// Setup: seeded owner in the supplier org; the seeded prefix list advertise-out has rules.
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { signInAsSupplier } from '../support/bgp.js';

test(
  'the prefix list rules list shows the rules and an old rule URL redirects to it',
  { timeout: 180_000 },
  async ({ app, screen, browser }) => {
    await signInAsSupplier(app, screen);
    for (const path of ['/bgp/prefix-list-rules', '/bgp/prefix-list-rules/00000000-0000-0000-0000-000000000000']) {
      await app.open(path);
      await expect(browser).toHaveURL(/\/bgp\/prefix-list-rules\/?(\?.*)?$/, { timeout: 30_000 });
      await expect(screen.getByRole('heading', 'Prefix List Rules')).toBeVisible({ timeout: 30_000 });
      await expect(screen.getByText('advertise-out').first()).toBeVisible();
    }
  },
);
