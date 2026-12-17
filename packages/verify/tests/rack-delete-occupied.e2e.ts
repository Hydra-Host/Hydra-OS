// Proves: deleting a rack that holds devices is refused with the reason and leaves the user on the rack; it deletes once each device is unracked or decommissioned.
// Setup: seeded owner hydraos@hydraos.local; a fresh rack in sim-zone with two SQL-seeded devices racked at U5 and U6.
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { signIn } from '../support/auth.js';
import { expectAppShell } from '../support/organizations.js';
import {
  decommissionDevice,
  openRack,
  placeDevice,
  racksNamed,
  statusOf,
  toast,
  withRackLab,
} from '../support/racks.js';

test('a rack that still holds devices cannot be deleted', { timeout: 300_000 }, async ({ app, screen, browser }) => {
  await withRackLab(
    async (lab) => {
      const rack = await lab.createRack('occupied');
      const [unracked, decommissioned] = lab.devices;
      if (!unracked || !decommissioned) throw new Error('the lab seeded fewer than two devices');
      const assignmentId = await placeDevice(lab.owner, rack.id, unracked.id, 5);
      await placeDevice(lab.owner, rack.id, decommissioned.id, 6);
      const owner = credentials.user('owner');
      await signIn(app, screen, owner.username, owner.password);
      await expectAppShell(screen);

      await openRack(app, screen, rack);
      await screen.getByRole('link', { name: 'Delete' }).tap();
      await screen.getByRole('alertdialog').getByRole('button', { name: 'Delete Rack' }).tap();
      await expect(toast(screen, 'Rack still holds 2 devices; unrack them before deleting it')).toBeVisible({
        timeout: 30_000,
      });
      await expect(screen.getByText('Rack deleted')).toHaveCount(0);
      await expect(browser).toHaveURL(new RegExp(`/dcim/racks/${rack.id}/delete$`));
      expect((await racksNamed(lab.owner, rack.name)).map((listed) => listed.deviceCount)).toEqual([2]);

      const rackPath = `/api/v1/dcim/racks/${rack.id}`;
      expect(await statusOf(lab.owner, 'DELETE', `/api/v1/dcim/rack-assignments/${assignmentId}`, {})).toBe(204);
      expect(await statusOf(lab.owner, 'DELETE', rackPath, {})).toBe(409);
      await decommissionDevice(decommissioned.id);
      expect(await statusOf(lab.owner, 'DELETE', rackPath, {})).toBe(204);
      expect(await racksNamed(lab.owner, rack.name)).toEqual([]);
    },
    { devices: 2 },
  );
});
