// Proves: the seeded mis-cabled uplink is flagged as a type mismatch and the port cabled to the transit circuit traces onto it.
// Setup: seeded owner hydraos@hydraos.local (read only) and the seed's sim-tor-1 cabling (55-dcim.py).
import { test } from '@e2e-dev/web';
import { credentials, expect } from 'e2e';
import { signIn } from '../support/auth.js';
import { interfaceNamed, row, trace, tracePage } from '../support/cabling.js';
import { expectAppShell, ownerApi } from '../support/organizations.js';

const SWITCH = 'sim-tor-1';
const MISCABLED = `${SWITCH} swp49`;
const TRANSIT = 'SIM-XC-001';

test(
  'the seeded mis-cabled uplink is flagged and the transit port traces to its circuit',
  { timeout: 240_000 },
  async ({ app, screen }) => {
    const api = await ownerApi();
    const transitPort = await interfaceNamed(api, SWITCH, 'swp50');
    const path = await trace(api, transitPort);
    expect(path.segments.at(-1)?.far?.circuit).toMatchObject({ cid: TRANSIT, termSide: 'A' });

    const owner = credentials.user('owner');
    await signIn(app, screen, owner.username, owner.password);
    await expectAppShell(screen);
    await app.open('/dcim/cables');
    await screen.getByRole('textbox', 'Search cables').fill(MISCABLED);
    await expect(row(screen, MISCABLED).getByRole('img', 'Type mismatch')).toBeVisible({ timeout: 30_000 });

    await app.open(tracePage(transitPort));
    await expect(screen.getByRole('link', TRANSIT).first()).toBeVisible({ timeout: 30_000 });
    await expect(screen.getByText('Side A').first()).toBeVisible();
  },
);
