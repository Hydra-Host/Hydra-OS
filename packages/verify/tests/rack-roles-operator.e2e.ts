// Proves: the instance operator lists, creates, edits and deletes a rack role, and deleting it clears it from its racks.
// Setup: seeded owner hydraos@hydraos.local ("Hydra OS Org", the operator) with the seeded roles, plus a fresh rack in sim-zone.
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { signIn } from '../support/auth.js';
import { expectAppShell } from '../support/organizations.js';
import { rackRoleNames, rackRoles, readRack, SEEDED_RACK_ROLES, toast, withRackLab } from '../support/racks.js';

test(
  'the operator creates, edits and deletes a rack role, which clears it from its racks',
  { timeout: 300_000 },
  async ({ app, screen }) => {
    await withRackLab(async (lab) => {
      const created = lab.name('role');
      const renamed = lab.name('role-renamed');
      const owner = credentials.user('owner');
      await signIn(app, screen, owner.username, owner.password);
      await expectAppShell(screen);

      await app.open('/dcim/rack-roles');
      for (const role of SEEDED_RACK_ROLES) {
        await expect(screen.getByRole('row').filter({ hasText: role }).first()).toBeVisible({ timeout: 30_000 });
      }
      await screen.getByRole('link', { name: 'Create Rack Role' }).tap();
      await screen.getByLabel('Name').fill(created);
      await screen.getByLabel('Slug').fill(created);
      await screen.getByRole('button', { name: 'Create Rack Role' }).tap();
      await expect(toast(screen, 'Rack role created')).toBeVisible({ timeout: 30_000 });
      const role = (await rackRoles(lab.owner)).find((candidate) => candidate.name === created);
      if (!role) throw new Error(`the rack role ${created} was not created`);
      const rack = await lab.createRack('roled', { roleId: role.id });

      await app.open(`/dcim/rack-roles/${role.id}`);
      await expect(screen.getByRole('heading', { name: created })).toBeVisible({ timeout: 30_000 });
      await screen.getByRole('link', { name: 'Edit' }).tap();
      await expect(screen.getByLabel('Name')).toHaveValue(created, { timeout: 30_000 });
      await screen.getByLabel('Name').fill(renamed);
      await screen.getByRole('button', { name: 'Save Changes' }).tap();
      await expect(toast(screen, 'Rack role updated')).toBeVisible({ timeout: 30_000 });
      await expect(screen.getByRole('heading', { name: renamed })).toBeVisible({ timeout: 30_000 });

      await screen.getByRole('link', { name: 'Delete' }).tap();
      await screen.getByRole('alertdialog').getByRole('button', { name: 'Delete Rack Role' }).tap();
      await expect(toast(screen, 'Rack role deleted')).toBeVisible({ timeout: 30_000 });
      expect(await rackRoleNames(lab.owner)).not.toContain(renamed);
      expect((await readRack(lab.owner, rack.id)).roleId).toBeNull();
    });
  },
);
