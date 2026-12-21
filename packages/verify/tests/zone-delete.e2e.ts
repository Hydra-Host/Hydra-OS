// Proves: deleting a zone through the API is refused while one of its prefixes has DHCP on, and otherwise removes it from the list, the zone pickers and Redis.
// Setup: the seeded owner with a fresh zone and a fresh zone prefix, both removed afterwards; the web app has no zone delete.
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { signIn } from '../support/auth.js';
import { expectAppShell, ownerApi } from '../support/organizations.js';
import {
  createZone,
  createZonePrefix,
  deletePrefix,
  deleteZone,
  mintRegistrationToken,
  redisAuthenticates,
  SEED_ZONE,
  setDhcpMode,
  zoneNames,
} from '../support/zones.js';

test(
  'a zone with a DHCP prefix cannot be deleted, and a deleted zone leaves the list and pickers',
  { timeout: 300_000 },
  async ({ app, agent, screen }) => {
    const owner = await ownerApi();
    const zone = await createZone(owner, 'delete');
    const { redisCredential } = await mintRegistrationToken(owner, zone.id);
    const prefixId = await createZonePrefix(owner, zone.id);
    try {
      await setDhcpMode(owner, prefixId, 'AUTHORITATIVE');
      const refused = await owner.request('DELETE', `/api/v1/zones/${zone.id}`);
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).toContain('still have DHCP enabled');
      expect(await zoneNames(owner)).toContain(zone.name);

      await setDhcpMode(owner, prefixId, 'OFF');
      expect((await owner.request('DELETE', `/api/v1/zones/${zone.id}`)).status).toBe(204);
      expect(await zoneNames(owner)).not.toContain(zone.name);
      expect((await owner.request('GET', `/api/v1/zones/${zone.id}`)).status).toBe(404);
      if (redisCredential) {
        expect(await redisAuthenticates(redisCredential.username, redisCredential.password)).toBe(false);
      }

      const login = credentials.user('owner');
      await signIn(app, screen, login.username, login.password);
      await expectAppShell(screen);
      await app.open('/dcim/zones');
      await screen.getByLabel('Search zones').fill(SEED_ZONE.name);
      await expect(screen.getByRole('link', { name: SEED_ZONE.name, exact: true })).toBeVisible({ timeout: 30_000 });
      await screen.getByLabel('Search zones').fill(zone.name);
      await expect(screen.getByText('No zones found')).toBeVisible({ timeout: 30_000 });

      await app.open('/dcim/racks/create');
      await screen.getByRole('combobox', 'Zone').tap({ timeout: 30_000 });
      const search = screen.getByPlaceholder('Search zones…');
      await search.fill(SEED_ZONE.name);
      await expect(screen.getByRole('option', SEED_ZONE.name).first()).toBeVisible({ timeout: 30_000 });
      await search.fill(zone.name);
      await expect(screen.getByText('No zones found')).toBeVisible({ timeout: 30_000 });
      await agent.assert('The rack form zone picker finds no zone with the deleted zone name.');
    } finally {
      await setDhcpMode(owner, prefixId, 'OFF');
      await deleteZone(owner, zone.id);
      await deletePrefix(owner, prefixId);
    }
  },
);
