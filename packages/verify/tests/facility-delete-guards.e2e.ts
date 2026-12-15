// Proves: a facility with colocations or contacts, or a colocation with zones or contacts, can't be deleted, and an empty one can.
// Setup: fresh facilities and colocations, a fresh zone, and contacts written to the database since the operator surface adds them.
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import {
  colocationPath,
  facilityPage,
  facilityPath,
  randomPoint,
  signInAsOperator,
  toast,
  withLocations,
} from '../support/facilities.js';

test(
  "a facility or colocation that still holds something can't be deleted, and an empty one can",
  { timeout: 300_000 },
  async ({ app, agent, screen }) => {
    await withLocations('delete-guards', async (locations) => {
      const withColocation = await locations.createFacility('with-colocation');
      const zoned = await locations.createColocation(withColocation, 'zoned');
      const contacted = await locations.createColocation(withColocation, 'contacted');
      const empty = await locations.createColocation(withColocation, 'empty');
      const withContact = await locations.createFacility('with-contact');
      const emptyFacility = await locations.createFacility('empty');
      expect(await locations.attachZone(withColocation, zoned, await locations.createZone('zone', randomPoint()))).toBe(
        204,
      );
      await locations.addContact({ colocationId: contacted.id }, 'Colocation Contact');
      await locations.addContact({ facilityId: withContact.id }, 'Facility Contact');

      await signInAsOperator(app, screen);
      await app.open(facilityPage(withColocation));
      await screen.getByRole('link', 'Delete').tap({ timeout: 30_000 });
      await screen.getByRole('alertdialog').getByRole('button', 'Delete Facility').tap();
      await expect(toast(screen, /^Facility still has 3 colocation\(s\)/)).toBeVisible({ timeout: 30_000 });
      await agent.assert('The facility was not deleted because it still has colocations.');

      const remove = async (path: string) => (await locations.api.request('DELETE', path, {})).status;
      expect({
        zonedColocation: await remove(colocationPath(withColocation, zoned)),
        contactedColocation: await remove(colocationPath(withColocation, contacted)),
        contactedFacility: await remove(facilityPath(withContact)),
        emptyColocation: await remove(colocationPath(withColocation, empty)),
        emptyFacility: await remove(facilityPath(emptyFacility)),
      }).toEqual({
        zonedColocation: 409,
        contactedColocation: 409,
        contactedFacility: 409,
        emptyColocation: 204,
        emptyFacility: 204,
      });
      expect((await locations.api.request('GET', facilityPath(emptyFacility))).status).toBe(404);
      expect((await locations.api.request('GET', colocationPath(withColocation, zoned))).status).toBe(200);
    });
  },
);
