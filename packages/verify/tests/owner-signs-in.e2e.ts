// Proves: the seeded owner can sign in with email and password and gets a session.
// Setup: seeded owner hydraos@hydraos.local (read only).
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { expectBrowserSession, OWNER_EMAIL, signIn } from '../support/auth.js';

test('the seeded owner signs in and lands in the app', { timeout: 180_000 }, async ({ app, screen, browser }) => {
  const owner = credentials.user('owner');
  await signIn(app, screen, owner.username, owner.password);
  await expect(browser).toHaveURL(/\/dcim\/servers/, { timeout: 30_000 });
  await expectBrowserSession(browser, OWNER_EMAIL);
});
