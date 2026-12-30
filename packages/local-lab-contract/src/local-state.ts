import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// devenv/lib/local-state.sh moves the pre-rebrand brokkr-local folder on the next `task up`; until
// then a host has only the old one, so read it rather than an empty new one. Never move it here.
function hydraosLocalDir(parent: string): string {
  const current = join(parent, 'hydraos-local');
  const legacy = join(parent, 'brokkr-local');
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

/** Host-wide local-stack state: the slot registry, the sudoers and bootstrap markers, the installer logs. */
export function localStateDir(): string {
  return hydraosLocalDir(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'));
}

/** Host-wide local-stack data: the scenario library. */
export function localDataDir(): string {
  return hydraosLocalDir(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'));
}
