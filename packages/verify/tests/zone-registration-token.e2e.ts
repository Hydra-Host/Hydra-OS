// Proves: on the Access tab the operator mints a zone controller registration token shown once with its 24-hour expiry, and can then invalidate it.
// Setup: the seeded owner (the instance operator, Redis ACL management on) on a fresh zone, deleted afterwards.
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { signIn } from '../support/auth.js';
import { expectAppShell } from '../support/organizations.js';
import { registrationTokens, withZone } from '../support/zones.js';

const DAY_MS = 24 * 60 * 60 * 1000;

test(
  'a minted registration token is shown once with its expiry and can be invalidated',
  { timeout: 300_000 },
  async ({ app, agent, screen }) => {
    await withZone('token', async (zone, owner) => {
      const login = credentials.user('owner');
      await signIn(app, screen, login.username, login.password);
      await expectAppShell(screen);
      await app.open(`/dcim/zones/${zone.id}/access`);
      await expect(screen.getByText(`No registration tokens minted for ${zone.name}.`)).toBeVisible({
        timeout: 30_000,
      });

      const mintedAt = Date.now();
      await screen.getByRole('button', 'Mint registration token').tap();
      const dialog = screen.getByRole('dialog', 'Registration token minted');
      await expect(dialog).toBeVisible({ timeout: 30_000 });
      const token = ((await dialog.getByText(/^[A-Za-z0-9_-]{43}$/).textContent()) ?? '').trim();
      expect(token).toHaveLength(43);
      await agent.assert('A dialog shows the registration token and warns it is the only time it will be shown.');

      const [minted] = await registrationTokens(owner, zone.id);
      expect(minted?.status).toBe('unused');
      expect(Math.abs((minted?.expiresAt.getTime() ?? 0) - (mintedAt + DAY_MS))).toBeLessThan(5 * 60 * 1000);
      await dialog.getByRole('button', 'Done').tap();
      const credentialDialog = screen.getByRole('dialog', 'Zone Redis credential');
      await expect(credentialDialog).toBeVisible({ timeout: 30_000 });
      await credentialDialog.getByRole('button', 'Done').tap();
      const row = screen.getByRole('row').filter({ hasText: 'unused' });
      await expect(row).toContainText(new Date(minted?.expiresAt ?? 0).toLocaleDateString());
      await expect(screen.getByText(token)).toHaveCount(0);

      await row.getByRole('button', 'Invalidate').tap();
      await screen.getByRole('alertdialog').getByRole('button', 'Invalidate token').tap();
      await expect(screen.getByRole('row').filter({ hasText: 'expired' })).toBeVisible({ timeout: 30_000 });
      expect((await registrationTokens(owner, zone.id)).map((t) => t.status)).toEqual(['expired']);
    });
  },
);
