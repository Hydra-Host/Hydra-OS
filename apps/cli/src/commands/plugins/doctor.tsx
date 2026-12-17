import { cliName } from '@repo/cli-core/cli-name';
import { Command } from 'commander';
import React from 'react';
import { getApiUrl } from '../../config/env.js';
import { getAuthenticatedClient } from '../../core/client.js';
import { getPluginStatus } from '../../core/plugins/status.js';
import { PluginStatusView } from '../../tui/components/plugin-status-view.js';
import { renderOnce } from '../../tui/render-once.js';
import { renderJson, withSpinner } from '../../ui/table.js';

export function registerDoctorCommand(parent: Command): void {
  parent
    .command('doctor')
    .description('Show why each hub plugin is on or off and where its settings come from')
    .option('--json', 'Print the hub plugin status document as JSON', false)
    .addHelpText(
      'after',
      `
Shows the hub SDK version, the config layers in merge order, one row per discovered plugin
package and the source of each setting. It never prints a setting value. Only the instance
operator and staff can read the hub plugin status.

Examples:
  ${cliName()} plugins doctor              Render the hub plugin status
  ${cliName()} plugins doctor --json       Print the GET /api/v1/plugins/status body`,
    )
    .action(async (flags: { json: boolean }) => {
      const hubUrl = getApiUrl();
      const status = await withSpinner('Fetching plugin status...', async () =>
        getPluginStatus(getAuthenticatedClient(), hubUrl),
      );

      if (flags.json) {
        renderJson(status);
        return;
      }

      renderOnce(<PluginStatusView status={status} hubUrl={hubUrl} />);
    });
}
