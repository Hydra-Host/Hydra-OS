// Proves: a supplier org's sidebar has the infrastructure sections and a customer org's sidebar has none of them.
// Setup: seeded owner hydraos@hydraos.local (read only) for the supplier; a fresh user's new customer org for the customer.
import { test } from '@e2e-dev/web';
import { credentials, expect, secrets } from 'e2e';
import { createUser, signIn } from '../support/auth.js';
import { createOrganization, expectAppShell, SUPPLIER_SECTIONS } from '../support/organizations.js';

test(
  'only supplier organizations see the infrastructure sections in the sidebar',
  { timeout: 300_000 },
  async ({ app, agent, screen, browser }) => {
    const owner = credentials.user('owner');
    await signIn(app, screen, owner.username, owner.password);
    await expect(browser).toHaveURL(/\/dcim\/servers/, { timeout: 30_000 });
    await expectAppShell(screen);
    await agent.assert(`The sidebar has the ${SUPPLIER_SECTIONS} sections.`);

    await app.clearState();
    const { user, api } = await createUser();
    await createOrganization(api, 'sidebar');
    await signIn(app, screen, user.email, secrets.get('test-password'));
    await expect(browser).toHaveURL(/\/deployments/, { timeout: 30_000 });
    await expectAppShell(screen);
    await agent.assert(
      `The sidebar has Dashboard, Rentals and Organization Settings, and none of the ${SUPPLIER_SECTIONS} sections.`,
    );
  },
);
