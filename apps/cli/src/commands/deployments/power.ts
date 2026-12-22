import * as p from '@clack/prompts';
import { cliName } from '@repo/cli-core/cli-name';
import chalk from 'chalk';
import { Command } from 'commander';
import { getAuthenticatedClient } from '../../core/client.js';
import { VALID_POWER_ACTIONS, type PowerAction } from '../../core/constants.js';
import { powerControlDeployment, powerCycleDeployment } from '../../core/deployments/mutations.js';
import { requireManagePermission } from '../../core/permissions.js';
import { fail, ok } from '../../ui/format.js';
import { prompt } from '../../ui/prompt.js';
import { renderJson, withSpinner } from '../../ui/table.js';
import { resolveDeploymentId } from './select-deployment.js';

export function registerPowerCommand(parent: Command): void {
  parent
    .command('deployments:power')
    .description('Power on, off, or cycle a deployment')
    .argument('[id]', 'Deployment ID')
    .option('--action <action>', 'Power action: on, off, or cycle')
    .option('--force', 'Skip confirmation for power cycle', false)
    .option('--json', 'Output as JSON', false)
    .addHelpText(
      'after',
      `
Actions:
  on     Power on the device via IPMI
  off    Power off the device via IPMI
  cycle  Graceful shutdown, forced off after 90 seconds, then power on

Examples:
  ${cliName()} deployments:power                                 Interactive mode
  ${cliName()} deployments:power <id> --action on                One-shot: power on
  ${cliName()} deployments:power <id> --action cycle --force     Power cycle without confirmation
  ${cliName()} deployments:power <id> --action cycle --json      Power cycle with JSON`,
    )
    .action(async (idArg: string | undefined, flags: { action?: string; force: boolean; json: boolean }) => {
      requireManagePermission('device:power-control');
      const client = getAuthenticatedClient();
      const id = await resolveDeploymentId(client, idArg);

      let action = flags.action as PowerAction | undefined;

      if (action && !VALID_POWER_ACTIONS.includes(action)) {
        fail(`Invalid action "${action}". Must be one of: ${VALID_POWER_ACTIONS.join(', ')}`);
      }

      if (!action) {
        p.intro(chalk.bold('Power Control'));
        action = prompt(
          await p.select({
            message: 'Action',
            options: [
              { value: 'on' as const, label: 'Power On', hint: 'Turn on via IPMI' },
              { value: 'off' as const, label: 'Power Off', hint: 'Shut down via IPMI' },
              { value: 'cycle' as const, label: 'Power Cycle', hint: 'Graceful shutdown, forced off after 90 seconds' },
            ],
          }),
        );
      }

      if (action === 'cycle' && !flags.force) {
        const confirmed = prompt(
          await p.confirm({
            message:
              'Power cycle will shut the device down gracefully, force the power off if it is still on after 90 seconds, and power it back on. All running processes will be stopped. Continue?',
          }),
        );
        if (!confirmed) {
          p.cancel('Cancelled');
          process.exit(0);
        }
      }

      const result = await withSpinner(`Power ${action}...`, async () => {
        if (action === 'cycle') {
          return powerCycleDeployment(client, id);
        }
        return powerControlDeployment(client, id, action!);
      });

      if (flags.json) {
        renderJson(result);
        return;
      }

      ok(`Power ${action} initiated`);
    });
}
