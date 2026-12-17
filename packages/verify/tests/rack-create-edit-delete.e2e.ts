// Proves: a supplier creates a rack in a zone, edits its name and height, and deletes it.
// Setup: seeded owner hydraos@hydraos.local in sim-zone; the rack is made in the UI and removed by the lab if the test stops early.
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { signIn } from '../support/auth.js';
import { expectAppShell } from '../support/organizations.js';
import { pickOption, racksNamed, SIM_ZONE, toast, withRackLab } from '../support/racks.js';

test('a supplier creates, edits and deletes a rack', { timeout: 300_000 }, async ({ app, screen, browser }) => {
  await withRackLab(async (lab) => {
    const created = lab.name('created');
    const renamed = lab.name('renamed');
    const owner = credentials.user('owner');
    await signIn(app, screen, owner.username, owner.password);
    await expectAppShell(screen);

    await app.open('/dcim/racks');
    await screen.getByRole('link', { name: 'Create Rack' }).tap();
    await pickOption(screen, 'Zone', 'Search zones…', SIM_ZONE);
    await screen.getByLabel('Name').fill(created);
    await screen.getByLabel('Height (U)').fill('24');
    await screen.getByRole('button', { name: 'Create Rack' }).tap();
    await expect(toast(screen, 'Rack created')).toBeVisible({ timeout: 30_000 });
    expect((await racksNamed(lab.owner, created)).map(({ name, heightU }) => ({ name, heightU }))).toEqual([
      { name: created, heightU: 24 },
    ]);

    await screen.getByLabel('Search racks').fill(created);
    await screen.getByRole('link', { name: created }).tap();
    await expect(screen.getByRole('heading', { name: created })).toBeVisible({ timeout: 30_000 });
    await screen.getByRole('link', { name: 'Edit' }).first().tap();
    await expect(screen.getByLabel('Name')).toHaveValue(created, { timeout: 30_000 });
    await screen.getByLabel('Name').fill(renamed);
    await screen.getByLabel('Height (U)').fill('36');
    await screen.getByRole('button', { name: 'Save Changes' }).tap();
    await expect(screen.getByRole('heading', { name: renamed })).toBeVisible({ timeout: 30_000 });
    expect((await racksNamed(lab.owner, renamed)).map(({ heightU }) => heightU)).toEqual([36]);

    await screen.getByRole('link', { name: 'Delete' }).tap();
    await screen.getByRole('alertdialog').getByRole('button', { name: 'Delete Rack' }).tap();
    await expect(toast(screen, 'Rack deleted')).toBeVisible({ timeout: 30_000 });
    await expect(browser).toHaveURL(/\/dcim\/racks\/?$/);
    expect(await racksNamed(lab.owner, lab.name(''))).toEqual([]);
  });
});
