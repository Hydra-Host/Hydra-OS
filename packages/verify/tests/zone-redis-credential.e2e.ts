// Proves: the first registration token mint of a new zone shows a working Redis credential exactly once, and rotating it on the Access tab issues a new one that revokes the old.
// Setup: the seeded owner with Redis ACL management on; the credential is checked by authenticating to Redis, and the zone is deleted afterwards.
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { signIn } from '../support/auth.js';
import { expectAppShell, ownerApi } from '../support/organizations.js';
import {
  deleteZone,
  freshZoneName,
  redisAuthenticates,
  shownCredential,
  submitNewZone,
  zoneIdNamed,
} from '../support/zones.js';

test(
  'the first registration token mint shows the zone Redis credential once, and rotating it issues a new one',
  { timeout: 300_000 },
  async ({ app, agent, screen, browser }) => {
    const owner = await ownerApi();
    const name = freshZoneName('redis');
    const login = credentials.user('owner');
    await signIn(app, screen, login.username, login.password);
    await expectAppShell(screen);

    await submitNewZone(app, screen, name);
    await expect(browser).toHaveURL(/\/dcim\/zones\/?$/, { timeout: 30_000 });
    const id = await zoneIdNamed(owner, name);
    try {
      await app.open(`/dcim/zones/${id}/access`);
      await expect(screen.getByRole('heading', 'Zone Redis credential')).toHaveCount(0);
      await screen.getByRole('button', 'Mint registration token').tap();
      await screen.getByRole('dialog', 'Registration token minted').getByRole('button', 'Done').tap();
      await expect(screen.getByRole('heading', 'Zone Redis credential')).toBeVisible({ timeout: 30_000 });
      const first = await shownCredential(browser);
      expect(first.username).toBe(`brokkr-spoke-${id}`);
      expect(await redisAuthenticates(first.username, first.password)).toBe(true);
      await agent.assert('A dialog shows the zone Redis username and password and warns it will not be shown again.');
      await screen.getByRole('button', 'Done').tap();

      await expect(screen.getByRole('button', 'Rotate credential')).toBeVisible({ timeout: 30_000 });
      await expect(screen.getByText(first.password)).toHaveCount(0);
      await screen.getByRole('button', 'Rotate credential').tap();
      await screen.getByRole('alertdialog').getByRole('button', 'Rotate credential').tap();
      await expect(screen.getByRole('heading', 'Zone Redis credential')).toBeVisible({ timeout: 30_000 });
      const rotated = await shownCredential(browser);

      expect(rotated.username).toBe(first.username);
      expect(rotated.password).not.toBe(first.password);
      expect(await redisAuthenticates(rotated.username, rotated.password)).toBe(true);
      expect(await redisAuthenticates(first.username, first.password)).toBe(false);
      await screen.getByRole('button', 'Done').tap();
      await expect(screen.getByText(rotated.password)).toHaveCount(0);
    } finally {
      await deleteZone(owner, id);
    }
  },
);
