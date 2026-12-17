// Proves: shrinking a rack below a device it holds is refused with the reason, and the height stays.
// Setup: seeded owner hydraos@hydraos.local; a fresh 42U rack in sim-zone with a SQL-seeded device racked at U30.
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { signIn } from '../support/auth.js';
import { expectAppShell } from '../support/organizations.js';
import { openRack, placeDevice, readRack, toast, withRackLab } from '../support/racks.js';

test('a rack cannot shrink below a device it holds', { timeout: 300_000 }, async ({ app, screen }) => {
  await withRackLab(
    async (lab) => {
      const rack = await lab.createRack('shrink');
      const [device] = lab.devices;
      if (!device) throw new Error('the lab seeded no device');
      await placeDevice(lab.owner, rack.id, device.id, 30);
      const owner = credentials.user('owner');
      await signIn(app, screen, owner.username, owner.password);
      await expectAppShell(screen);

      await openRack(app, screen, rack, 'edit');
      await expect(screen.getByLabel('Height (U)')).toHaveValue('42', { timeout: 30_000 });
      await screen.getByLabel('Height (U)').fill('20');
      await screen.getByRole('button', { name: 'Save Changes' }).tap();
      await expect(
        toast(screen, 'Cannot reduce rack height: device at position 30 extends to U30, but new max is U20'),
      ).toBeVisible({ timeout: 30_000 });
      expect((await readRack(lab.owner, rack.id)).heightU).toBe(42);
    },
    { devices: 1 },
  );
});
