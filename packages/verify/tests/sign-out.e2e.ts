// Proves: logging out ends the session, shows the public inventory, and protected pages need login again.
// Setup: seeded owner hydraos@hydraos.local (read only).
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { expectBrowserSession, signIn, signOutFromAccountMenu } from '../support/auth.js';

test('signing out ends the session', { timeout: 240_000 }, async ({ app, agent, screen, browser }) => {
  const owner = credentials.user('owner');
  await signIn(app, screen, owner.username, owner.password);
  await expect(browser).toHaveURL(/\/dcim\/servers/, { timeout: 30_000 });

  await signOutFromAccountMenu(screen);
  await expectBrowserSession(browser, null);

  await app.open('/');
  await expect(browser).toHaveURL(/\/inventory/);
  await agent.assert('The public inventory is showing, with a Log In link.');

  await app.open('/dashboard');
  await expect(browser).toHaveURL(/\/auth\/login/);
});
