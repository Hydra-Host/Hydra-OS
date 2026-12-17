// Proves: a signed-out visitor who opens a protected page is sent to login, then back to that page with its data loaded.
// Setup: seeded owner hydraos@hydraos.local (read only).
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { submitLogin } from '../support/auth.js';

test(
  'a signed-out visitor returns to the requested page after login',
  { timeout: 240_000 },
  async ({ app, agent, screen, browser }) => {
    await app.open('/deployments');
    await expect(browser).toHaveURL(/\/auth\/login/, { timeout: 30_000 });
    await agent.assert('A login form with email and password fields is showing.');

    const owner = credentials.user('owner');
    await submitLogin(screen, owner.username, owner.password);
    await expect(browser).toHaveURL(/\/deployments\/?$/, { timeout: 30_000 });
    await agent.assert('The deployments page lists the Default Project and shows no error message.');
  },
);
