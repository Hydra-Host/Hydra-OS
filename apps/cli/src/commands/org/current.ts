import { cliName } from '@repo/cli-core/cli-name';
import { HubRedirectError } from '@repo/cli-core/hub-redirect';
import chalk from 'chalk';
import { Command } from 'commander';
import { getApiUrl, getConnectionMode, initConfigIfNeeded } from '../../config/env.js';
import { getActiveOrg, type StoredOrg } from '../../config/store.js';
import { verifyApiKey } from '../../core/auth.js';
import { findCredential } from '../../core/fetch.js';
import { dim, fail, formatTenantType } from '../../ui/format.js';
import { renderJson, withSpinner } from '../../ui/table.js';

// An API key is bound to one org, so the stored org file (stale, or never written
// for an env key) cannot answer for it; ask the API with the key requests send.
async function resolveCurrentOrg(): Promise<StoredOrg | null> {
  const credential = findCredential();
  if (!credential || !('apiKey' in credential)) return getActiveOrg();

  const org = await withSpinner('Checking API key...', () => verifyApiKey(getApiUrl(), credential.apiKey), {
    onError: (err) => {
      // A refused redirect checked no key: the spinner line already says what happened.
      if (err instanceof HubRedirectError) return;
      fail(`API key invalid or expired. Run: ${chalk.bold(`${cliName()} login --api-key`)}`);
    },
  });
  return { id: org.organizationId, name: org.organizationName, tenantType: org.tenantType };
}

export function registerOrgCurrentCommand(parent: Command): void {
  parent
    .command('current')
    .description('Show the active organization')
    .option('--json', 'Output as JSON', false)
    .action(async (flags: { json: boolean }) => {
      initConfigIfNeeded();

      if (getConnectionMode() === 'bridge') {
        const { getSession: fetchSession } = await import('../../core/auth.js');
        const session = await withSpinner('Checking session...', () => fetchSession());
        if (session.activeOrganizationId) {
          if (flags.json) {
            renderJson({ id: session.activeOrganizationId, mode: 'bridge' });
            return;
          }
          console.log(`\n  Organization: ${chalk.bold(session.activeOrganizationId)} ${dim('(bridge)')}\n`);
        } else {
          fail(`No organization selected. Run: ${chalk.bold(`${cliName()} org select`)}`);
        }
        return;
      }

      const current = await resolveCurrentOrg();
      if (!current) {
        fail(`No organization selected. Run: ${chalk.bold(`${cliName()} org select`)}`);
      }

      if (flags.json) {
        renderJson({
          id: current.id,
          name: current.name,
          tenantType: current.tenantType,
          role: current.role ?? null,
        });
        return;
      }

      const roleLabel = current.role ? ` · ${current.role}` : '';
      console.log(`\n  ${chalk.bold(current.name)} ${dim(`[${formatTenantType(current.tenantType)}${roleLabel}]`)}\n`);
    });
}
