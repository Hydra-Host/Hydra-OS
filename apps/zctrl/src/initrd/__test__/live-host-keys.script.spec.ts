// Proves the live init-bottom brokkr script creates fresh ssh host keys in the live root.
// Runs the script with sh against a temp root and a chroot stub on PATH.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '..', '..', '..', 'boot', 'initrd-live', 'scripts', 'init-bottom', 'brokkr');
const KEY_TYPES = ['rsa', 'ecdsa', 'ed25519'];
const SHADOW = 'root:$6$salt$hash:19000:0:99999:7:::\ndaemon:*:19000:0:99999:7:::\nubuntu:!:19000:0:99999:7:::\n';

const STUB = `#!/bin/sh
echo "$*" >> "$STUB_CALLS"
case "$STUB_MODE" in
  fail) exit 1 ;;
  partial) echo new-rsa > "$1/etc/ssh/ssh_host_rsa_key"; exit 0 ;;
esac
for type in rsa ecdsa ed25519; do
  echo "new-$type" > "$1/etc/ssh/ssh_host_\${type}_key"
  echo "new-$type.pub" > "$1/etc/ssh/ssh_host_\${type}_key.pub"
done
`;

let work: string;
let root: string;
let calls: string;

function bakedKey(type: string, pub = false): string {
  return join(root, 'etc', 'ssh', `ssh_host_${type}_key${pub ? '.pub' : ''}`);
}

function buildRoot(withSshd: boolean): void {
  mkdirSync(join(root, 'etc', 'ssh'), { recursive: true });
  mkdirSync(join(root, 'usr', 'sbin'), { recursive: true });
  if (withSshd) {
    writeFileSync(join(root, 'usr', 'sbin', 'sshd'), '#!/bin/sh\n');
    chmodSync(join(root, 'usr', 'sbin', 'sshd'), 0o755);
  }
  for (const type of KEY_TYPES) {
    writeFileSync(bakedKey(type), `baked-${type}\n`);
    writeFileSync(bakedKey(type, true), `baked-${type}.pub\n`);
  }
  writeFileSync(join(root, 'etc', 'shadow'), SHADOW);
}

function runScript(mode: string) {
  return spawnSync('sh', ['-e', SCRIPT], {
    encoding: 'utf8',
    env: { PATH: `${join(work, 'shim')}:${process.env.PATH ?? ''}`, rootmnt: root, STUB_CALLS: calls, STUB_MODE: mode },
  });
}

function bakedKeyFiles(): string[] {
  return readdirSync(join(root, 'etc', 'ssh')).filter((name) => {
    const text = readFileSync(join(root, 'etc', 'ssh', name), 'utf8');
    return text.startsWith('baked-');
  });
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'live-host-keys-'));
  root = join(work, 'root');
  calls = join(work, 'calls');
  mkdirSync(join(work, 'shim'));
  writeFileSync(join(work, 'shim', 'chroot'), STUB);
  chmodSync(join(work, 'shim', 'chroot'), 0o755);
  writeFileSync(calls, '');
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('live init-bottom brokkr script host keys', () => {
  it('replaces the baked host keys with new ones and leaves etc/shadow alone', () => {
    buildRoot(true);
    const run = runScript('ok');
    expect(run.status).toBe(0);
    for (const type of KEY_TYPES) {
      expect(readFileSync(bakedKey(type), 'utf8')).toBe(`new-${type}\n`);
      expect(readFileSync(bakedKey(type, true), 'utf8')).toBe(`new-${type}.pub\n`);
    }
    expect(bakedKeyFiles()).toEqual([]);
    expect(readFileSync(calls, 'utf8').trim()).toBe(`${root} /usr/bin/ssh-keygen -A`);
    expect(readFileSync(join(root, 'etc', 'shadow'), 'utf8')).toBe(SHADOW);
  });

  it('fails and leaves no baked key behind when key creation fails', () => {
    buildRoot(true);
    const run = runScript('fail');
    expect(run.status).not.toBe(0);
    expect(bakedKeyFiles()).toEqual([]);
    expect(existsSync(bakedKey('ed25519'))).toBe(false);
  });

  it('fails when key creation succeeds without an ed25519 key', () => {
    buildRoot(true);
    const run = runScript('partial');
    expect(run.status).not.toBe(0);
    expect(bakedKeyFiles()).toEqual([]);
  });

  it.runIf(existsSync('/dev/full'))('reaches the panic handler when the console write fails', () => {
    buildRoot(true);
    const marker = join(work, 'panic-reached');
    const patched = join(work, 'brokkr-patched');
    const functions = join(work, 'functions');
    writeFileSync(functions, `panic() { echo "$@"; echo reached > "${marker}"; exit 3; }\n`);
    writeFileSync(patched, readFileSync(SCRIPT, 'utf8').replaceAll('/scripts/functions', functions));
    const full = openSync('/dev/full', 'w');
    try {
      const run = spawnSync('sh', ['-e', patched], {
        stdio: ['ignore', full, 'pipe'],
        env: { PATH: `${join(work, 'shim')}:${process.env.PATH ?? ''}`, rootmnt: root, STUB_CALLS: calls, STUB_MODE: 'fail' },
      });
      expect(run.status).toBe(3);
    } finally {
      closeSync(full);
    }
    expect(existsSync(marker)).toBe(true);
  });

  it('leaves no baked key behind when the overlay copy fails', () => {
    buildRoot(true);
    const overlay = join(work, 'overlay');
    const failing = join(work, 'failing');
    const patched = join(work, 'brokkr-patched');
    mkdirSync(overlay);
    mkdirSync(failing);
    writeFileSync(join(failing, 'cp'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(failing, 'cp'), 0o755);
    writeFileSync(
      patched,
      readFileSync(SCRIPT, 'utf8').replace('[ -d /brokkr ]', `[ -d ${overlay} ]`).replace('cp -a /brokkr/.', `cp -a ${overlay}/.`),
    );
    const run = spawnSync('sh', ['-e', patched], {
      encoding: 'utf8',
      env: {
        PATH: `${failing}:${join(work, 'shim')}:${process.env.PATH ?? ''}`,
        rootmnt: root,
        STUB_CALLS: calls,
        STUB_MODE: 'ok',
      },
    });
    expect(run.status).not.toBe(0);
    expect(bakedKeyFiles()).toEqual([]);
  });

  it('skips the step when the live root has no sshd', () => {
    buildRoot(false);
    const run = runScript('ok');
    expect(run.status).toBe(0);
    for (const type of KEY_TYPES) {
      expect(readFileSync(bakedKey(type), 'utf8')).toBe(`baked-${type}\n`);
    }
    expect(readFileSync(calls, 'utf8')).toBe('');
  });
});
