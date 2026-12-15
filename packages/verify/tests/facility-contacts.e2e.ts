// Proves: facility and colocation Contacts tabs list their contacts with no way to add, edit or remove one.
// Setup: a fresh facility and colocation with a contact each, written to the database since the operator surface adds them.
import { test } from '@e2e-dev/web';
import type { Screen } from 'e2e';
import { expect } from 'e2e';
import { colocationPage, facilityPage, signInAsOperator, withLocations } from '../support/facilities.js';

async function expectReadOnlyContact(screen: Screen, name: string): Promise<void> {
  await expect(screen.getByRole('row').filter({ hasText: name })).toBeVisible({ timeout: 30_000 });
  await expect(screen.getByRole('main').getByRole('button', /add|new|edit|delete|remove/i)).toHaveCount(0);
}

test('facility and colocation contacts are listed read-only', { timeout: 300_000 }, async ({ app, agent, screen }) => {
  await withLocations('contacts', async (locations) => {
    const facility = await locations.createFacility('facility');
    const colocation = await locations.createColocation(facility, 'colocation');
    await locations.addContact({ facilityId: facility.id }, 'Facility Site Lead');
    await locations.addContact({ colocationId: colocation.id }, 'Colocation Site Lead');

    await signInAsOperator(app, screen);
    await app.open(`${facilityPage(facility)}/contacts`);
    await expectReadOnlyContact(screen, 'Facility Site Lead');
    await agent.assert('The Contacts table lists Facility Site Lead, a Site manager, with their email address.');

    await app.open(`${colocationPage(facility, colocation)}/contacts`);
    await expectReadOnlyContact(screen, 'Colocation Site Lead');
    await expect(screen.getByRole('row').filter({ hasText: 'Facility Site Lead' })).toHaveCount(0);
  });
});
