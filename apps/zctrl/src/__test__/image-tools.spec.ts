// Proves the release image installs no OpenSSH package and that no source file of the app starts an OpenSSH program.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const ZCTRL_ROOT = resolve(__dirname, '../..');
const SSH_CLIENT_PROGRAMS = ['ssh', 'scp', 'sftp', 'ssh-keygen', 'ssh-keyscan', 'ssh-agent', 'ssh-add'];

const SSH_COMMAND = new RegExp(
  `(?:^|[\\s|;&(\`'"=])(?:\\.{0,2}(?:/[\\w.-]+)*/)?(?:${SSH_CLIENT_PROGRAMS.join('|')})(?=$|[\\s\`'"|;&)])`,
  'm',
);

const RELEASE_FROM = /^FROM .* AS release$/m;

function dockerfile(): string {
  return readFileSync(join(ZCTRL_ROOT, 'Dockerfile'), 'utf8');
}

function releaseStage(): string {
  const text = dockerfile();
  const start = text.search(RELEASE_FROM);
  expect(start).toBeGreaterThan(-1);
  return text.slice(start);
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__test__' ? [] : sourceFiles(path);
    return entry.name.endsWith('.ts') && !/\.(spec|test)\.ts$/.test(entry.name) ? [path] : [];
  });
}

describe('zone controller release image tools', () => {
  it('installs no openssh package', () => {
    expect(releaseStage()).not.toMatch(/openssh/i);
  });

  it('lists no ssh client among the subprocess tools of the app', () => {
    const text = dockerfile();
    const comment = text.slice(0, text.search(RELEASE_FROM));
    expect(comment).toMatch(/^#\s+-\s+ipmitool\b/m);
    expect(comment).not.toMatch(/^#\s+-\s+ssh\b/m);
  });

  it('has no source file that names an ssh client program as a command', () => {
    const offenders = sourceFiles(join(ZCTRL_ROOT, 'src')).filter((file) =>
      SSH_COMMAND.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  it.each([
    ["spawn('ssh', args)", true],
    ['`ssh ${host} uptime`', true],
    ["run('/usr/bin/ssh-keygen -l -f key')", true],
    ['/bin/ssh host', true],
    ['/usr/local/bin/scp a b', true],
    ["spawn('./ssh')", true],
    ["sh -c 'cat key | ssh host'", true],
    ['const bin = "scp"', true],
    ["'ssh-ed25519 AAAA'", false],
    ["'sk-ssh-ed25519@openssh.com'", false],
    ["'sshd_config'", false],
    ["'/etc/ssh/ssh_config'", false],
    ["'.ssh/authorized_keys'", false],
  ])('classifies %s', (sample, expected) => {
    expect(SSH_COMMAND.test(sample)).toBe(expected);
  });
});
