// Proves: Zones lists the org's zones, and a zone created with a name, an address with coordinates and a contact is listed and placed in the region containing it.
// Setup: the seeded owner and seed zone; the new zone is deleted afterwards.
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { signIn } from '../support/auth.js';
import { expectAppShell, ownerApi } from '../support/organizations.js';
import {
  AUSTIN,
  deleteZone,
  freshZoneName,
  readZone,
  regionBySlug,
  SEED_REGION,
  SEED_ZONE,
  submitNewZone,
  zoneIdNamed,
  zoneIdsInRegion,
  zoneRow,
} from '../support/zones.js';

test(
  'a new zone is listed and placed in the region containing its address',
  { timeout: 300_000 },
  async ({ app, agent, screen, browser }) => {
    const owner = await ownerApi();
    const region = await regionBySlug(owner, SEED_REGION);
    const name = freshZoneName('create');
    const login = credentials.user('owner');
    await signIn(app, screen, login.username, login.password);
    await expectAppShell(screen);

    await app.open('/dcim/zones');
    await expect(screen.getByRole('link', { name: SEED_ZONE.name, exact: true })).toBeVisible({ timeout: 30_000 });
    await submitNewZone(app, screen, name);
    await expect(browser).toHaveURL(/\/dcim\/zones\/?$/, { timeout: 30_000 });
    const id = await zoneIdNamed(owner, name);
    try {
      await expect(zoneRow(screen, name)).toContainText('Austin, TX, US', { timeout: 30_000 });
      await expect(zoneRow(screen, name)).toContainText(region.name);
      expect((await readZone(owner, id)).primaryAddress?.latitude).toBe(AUSTIN.latitude);
      expect(await zoneIdsInRegion(owner, SEED_REGION)).toContain(id);

      await zoneRow(screen, name).getByText('Austin, TX, US').tap();
      await expect(screen.getByRole('dialog')).toContainText(region.name, { timeout: 30_000 });
      await agent.assert(`The zone side panel shows the new zone in the ${region.name} region.`);
    } finally {
      await deleteZone(owner, id);
    }
  },
);
