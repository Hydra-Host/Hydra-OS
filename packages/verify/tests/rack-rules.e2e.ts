// Proves: a rack name or facility ID already used in the zone is rejected, and heights outside 1–1000U are rejected.
// Setup: seeded owner hydraos@hydraos.local in sim-zone with one fresh rack holding a name and a facility ID.
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { signIn } from '../support/auth.js';
import { expectAppShell } from '../support/organizations.js';
import { pickOption, racksNamed, SIM_ZONE, statusOf, toast, withRackLab } from '../support/racks.js';

test(
  'duplicate rack names and facility IDs and out-of-range heights are rejected',
  { timeout: 300_000 },
  async ({ app, screen }) => {
    await withRackLab(async (lab) => {
      const taken = await lab.createRack('taken', { facilityId: lab.name('fid') });
      const owner = credentials.user('owner');
      await signIn(app, screen, owner.username, owner.password);
      await expectAppShell(screen);

      await app.open('/dcim/racks/create');
      await pickOption(screen, 'Zone', 'Search zones…', SIM_ZONE);
      await screen.getByLabel('Name').fill(taken.name);
      await screen.getByRole('button', { name: 'Create Rack' }).tap();
      await expect(toast(screen, 'Rack name must be unique per zone')).toBeVisible({ timeout: 30_000 });

      await screen.getByLabel('Name').fill(lab.name('fresh'));
      await screen.getByLabel('Facility ID').fill(lab.name('fid'));
      await screen.getByLabel('Name').press('Enter');
      await expect(toast(screen, 'Rack name and facility ID must be unique per zone')).toBeVisible({ timeout: 30_000 });

      await screen.getByLabel('Facility ID').fill('');
      await screen.getByLabel('Height (U)').fill('0');
      await screen.getByLabel('Name').press('Enter');
      await expect(screen.getByText('Height must be at least 1')).toBeVisible();

      await screen.getByLabel('Height (U)').fill('1001');
      await screen.getByLabel('Name').press('Enter');
      await expect(screen.getByText('Height must be at most 1000')).toBeVisible();
      expect((await racksNamed(lab.owner, lab.name(''))).map((rack) => rack.name)).toEqual([taken.name]);

      const path = `/api/v1/dcim/racks/${taken.id}`;
      const create = { name: lab.name('api'), zoneId: lab.zoneId };
      expect(await statusOf(lab.owner, 'POST', '/api/v1/dcim/racks', { ...create, heightU: 0 })).toBe(400);
      expect(await statusOf(lab.owner, 'POST', '/api/v1/dcim/racks', { ...create, heightU: 1001 })).toBe(400);
      expect(await statusOf(lab.owner, 'PATCH', path, { heightU: 0 })).toBe(400);
      expect(await statusOf(lab.owner, 'PATCH', path, { heightU: 1001 })).toBe(400);
      expect(await statusOf(lab.owner, 'PATCH', path, { heightU: 1000 })).toBe(200);
    });
  },
);
