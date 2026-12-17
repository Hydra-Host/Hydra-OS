// Proves: Racks lists the supplier's racks, and opening a row shows that rack's details in a side panel.
// Setup: seeded owner hydraos@hydraos.local with the seeded SIM-R1, plus a fresh 24U rack with a facility ID in sim-zone.
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { signIn } from '../support/auth.js';
import { expectAppShell } from '../support/organizations.js';
import { SEEDED_RACK, SIM_ZONE, withRackLab } from '../support/racks.js';

test(
  'racks lists the supplier racks and a row opens its details in a side panel',
  { timeout: 300_000 },
  async ({ app, agent, screen }) => {
    await withRackLab(async (lab) => {
      const rack = await lab.createRack('listed', { heightU: 24, facilityId: lab.name('fid') });
      const owner = credentials.user('owner');
      await signIn(app, screen, owner.username, owner.password);
      await expectAppShell(screen);

      await app.open('/dcim/racks');
      await expect(screen.getByRole('row').filter({ hasText: SEEDED_RACK })).toBeVisible({ timeout: 30_000 });
      await screen.getByLabel('Search racks').fill(rack.name);
      const row = screen.getByRole('row').filter({ hasText: rack.name });
      await expect(row).toContainText(SIM_ZONE, { timeout: 30_000 });
      await expect(row).toContainText('24');

      await row.tap();
      const panel = screen.getByRole('dialog', { name: rack.name });
      await expect(panel).toBeVisible();
      await expect(panel).toContainText(lab.name('fid'));
      await expect(panel).toContainText(SIM_ZONE);
      await agent.assert(
        `A side panel for ${rack.name} shows its facility ID, zone, device count, space used and an Edit button.`,
      );
    });
  },
);
