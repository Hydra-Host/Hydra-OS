// Proves: a supplier that isn't the instance operator sees the rack roles but no way to change them, and its writes get 403.
// Setup: seeded Supply Org owner supply@hydraos.local (read only), plus a fresh rack role made by the operator.
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { signInAsSupplier, supplyApi } from '../support/facilities.js';
import { rackRoleNames, SEEDED_RACK_ROLES, statusOf, withRackLab } from '../support/racks.js';

test(
  'a non-operator supplier sees rack roles but cannot create, edit or delete one',
  { timeout: 300_000 },
  async ({ app, agent, screen }) => {
    await withRackLab(async (lab) => {
      const role = await lab.createRole('guarded');
      await signInAsSupplier(app, screen);

      await app.open('/dcim/rack-roles');
      for (const seeded of SEEDED_RACK_ROLES) {
        await expect(screen.getByRole('row').filter({ hasText: seeded }).first()).toBeVisible({ timeout: 30_000 });
      }
      await expect(screen.getByRole('link', { name: 'Create Rack Role' })).toHaveCount(0);
      await screen.getByLabel('Search rack roles').fill(role.name);
      await screen.getByRole('row').filter({ hasText: role.name }).tap();
      const panel = screen.getByRole('dialog', { name: role.name });
      await expect(panel).toBeVisible({ timeout: 30_000 });
      await expect(panel.getByRole('link', { name: 'Edit' })).toHaveCount(0);

      await app.open(`/dcim/rack-roles/${role.id}`);
      await expect(screen.getByRole('heading', { name: role.name })).toBeVisible({ timeout: 30_000 });
      await expect(screen.getByRole('link', { name: 'Edit' })).toHaveCount(0);
      await expect(screen.getByRole('link', { name: 'Delete' })).toHaveCount(0);
      await agent.assert(`The ${role.name} rack role page offers no way to edit or delete it.`);

      const api = await supplyApi();
      const path = `/api/v1/dcim/rack-roles/${role.id}`;
      const blocked = lab.name('blocked');
      expect(await statusOf(api, 'POST', '/api/v1/dcim/rack-roles', { name: blocked, slug: blocked })).toBe(403);
      expect(await statusOf(api, 'PATCH', path, { name: blocked })).toBe(403);
      expect(await statusOf(api, 'DELETE', path, {})).toBe(403);
      const names = await rackRoleNames(lab.owner);
      expect(names).toContain(role.name);
      expect(names).not.toContain(blocked);
    });
  },
);
