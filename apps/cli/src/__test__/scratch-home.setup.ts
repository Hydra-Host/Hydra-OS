import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

// The first config read copies ~/.config/brokkr into ~/.config/hydraos, so no test may see the real home.
const home = mkdtempSync(join(tmpdir(), 'hydraos-cli-test-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

afterAll(() => rmSync(home, { recursive: true, force: true }));

if (homedir() !== home) {
  throw new Error('CLI tests require a private home directory. Run Vitest with --pool=forks.');
}
