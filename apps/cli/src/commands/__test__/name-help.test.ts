import { PLAIN_TEXT_RULES } from '@repo/api-client';
import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { registerAccountSshKeysCommands } from '../account/ssh-keys.js';
import { registerCreateProjectCommand } from '../deployments/create-project.js';

function afterHelp(command: Command | undefined): string {
  let text = '';
  command?.configureOutput({ writeOut: (chunk) => (text += chunk) });
  command?.outputHelp();
  return text;
}

describe('name help text', () => {
  it('states the shared plain text rule on create-project', () => {
    const program = new Command();
    registerCreateProjectCommand(program);

    expect(afterHelp(program.commands.find((c) => c.name() === 'deployments:create-project'))).toContain(
      PLAIN_TEXT_RULES,
    );
  });

  it('states the shared plain text rule on ssh-keys add', () => {
    const program = new Command();
    const account = program.command('account');
    registerAccountSshKeysCommands(account);
    const add = account.commands.find((c) => c.name() === 'ssh-keys')?.commands.find((c) => c.name() === 'add');

    expect(afterHelp(add)).toContain(PLAIN_TEXT_RULES);
  });
});
