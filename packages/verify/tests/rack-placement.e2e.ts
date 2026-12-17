// Proves: racking a device from the rack's Devices tab shows it at that unit in the Elevation, and unracking frees the unit.
// Setup: seeded owner hydraos@hydraos.local; a fresh 42U rack and one unracked SQL-seeded device in sim-zone.
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { signIn } from '../support/auth.js';
import { expectAppShell } from '../support/organizations.js';
import { frontElevationChip, openRack, pickOption, toast, withRackLab } from '../support/racks.js';

test(
  'a device racked from the devices tab shows in the elevation until it is unracked',
  { timeout: 300_000 },
  async ({ app, screen }) => {
    await withRackLab(
      async (lab) => {
        const rack = await lab.createRack('placement');
        const [device] = lab.devices;
        if (!device) throw new Error('the lab seeded no device');
        const owner = credentials.user('owner');
        await signIn(app, screen, owner.username, owner.password);
        await expectAppShell(screen);

        await openRack(app, screen, rack, 'devices');
        await screen.getByRole('button', { name: 'Rack device' }).tap();
        const dialog = screen.getByRole('dialog', { name: 'Rack a device' });
        await pickOption(screen, 'Device', 'Search unracked devices…', device.name);
        await dialog.getByLabel('Position (U)').fill('10');
        await dialog.getByLabel('Height (U)').fill('2');
        await dialog.getByRole('button', { name: 'Rack device' }).tap();
        await expect(toast(screen, `${device.name} placed at U10`)).toBeVisible({ timeout: 30_000 });

        await screen.getByRole('tab', { name: 'Elevation' }).tap();
        const chip = frontElevationChip(screen, device.name);
        await expect(chip).toBeVisible({ timeout: 30_000 });
        await chip.hover();
        await expect(screen.getByText('U10–U11 · Front')).toBeVisible();

        await screen.getByRole('tab', { name: 'Devices' }).tap();
        await screen.getByRole('button', { name: `Unrack ${device.name}` }).tap();
        await expect(toast(screen, `${device.name} unracked`)).toBeVisible({ timeout: 30_000 });
        await screen.getByRole('tab', { name: 'Elevation' }).tap();
        await expect(screen.getByRole('figure', { name: 'Front' })).toBeVisible({ timeout: 30_000 });
        await expect(frontElevationChip(screen, device.name)).toHaveCount(0);
      },
      { devices: 1 },
    );
  },
);
