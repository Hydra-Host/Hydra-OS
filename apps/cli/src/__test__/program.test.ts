import type { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { createProgram } from '../program.js';

vi.mock('../config/env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env.js')>()),
  getConnectionMode: () => 'http',
}));

function findCommand(root: Command, path: string[]): Command {
  return path.reduce((cmd, name) => {
    const next = cmd.commands.find((c) => c.name() === name);
    if (!next) throw new Error(`command not found: ${path.join(' ')}`);
    return next;
  }, root);
}

async function parseWith(path: string[], argv: string[]): Promise<{ target: Command; parentOpts: object }> {
  const program = createProgram();
  program.exitOverride();
  const target = findCommand(program, path);
  const ran = vi.fn();
  target.action(ran);
  await program.parseAsync(['node', 'brokkr', ...argv]);
  expect(ran).toHaveBeenCalledOnce();
  return { target, parentOpts: target.parent ? target.parent.opts() : {} };
}

describe('subcommand options shadowed by a parent option', () => {
  it.each([
    [
      ['account', 'ssh-keys', 'delete'],
      ['account', 'ssh-keys', 'delete', 'key-1', '--force', '--json'],
    ],
    [
      ['account', 'ssh-keys', 'add'],
      ['account', 'ssh-keys', 'add', '--name', 'k', '--key', 'ssh-ed25519 AAAA', '--json'],
    ],
    [
      ['account', 'profile', 'update'],
      ['account', 'profile', 'update', '--first-name', 'A', '--last-name', 'B', '--json'],
    ],
    [
      ['org', 'webhooks', 'stats'],
      ['org', 'webhooks', 'stats', '--json'],
    ],
    [
      ['org', 'webhooks', 'deliveries'],
      ['org', 'webhooks', 'deliveries', '--json'],
    ],
  ])('binds --json to %j', async (path, argv) => {
    const { target, parentOpts } = await parseWith(path, argv);
    expect(target.opts()).toMatchObject({ json: true });
    expect(parentOpts).toMatchObject({ json: false });
  });

  it('binds pagination flags to the deliveries subcommand', async () => {
    const { target } = await parseWith(
      ['org', 'webhooks', 'deliveries'],
      ['org', 'webhooks', 'deliveries', '--page', '2', '--page-size', '50'],
    );
    expect(target.opts()).toMatchObject({ page: '2', pageSize: '50' });
  });

  it.each([
    [
      ['account', 'ssh-keys'],
      ['account', 'ssh-keys', '--json'],
    ],
    [
      ['account', 'ssh-keys'],
      ['account', 'ssh-keys', 'key-1', '--json'],
    ],
    [
      ['account', 'profile'],
      ['account', 'profile', '--json'],
    ],
    [
      ['org', 'webhooks'],
      ['org', 'webhooks', '--json'],
    ],
    [
      ['org', 'webhooks'],
      ['org', 'webhooks', 'wh-1', '--json'],
    ],
  ])('still binds --json to the parent %j when no subcommand is given', async (path, argv) => {
    const { target } = await parseWith(path, argv);
    expect(target.opts()).toMatchObject({ json: true });
  });
});
