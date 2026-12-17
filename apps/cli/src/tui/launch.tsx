import { cliName } from '@repo/cli-core/cli-name';
import chalk from 'chalk';
import { render } from 'ink';
import React from 'react';
import { getActiveEnv, getApiUrl, initConfigIfNeeded } from '../config/env.js';
import { getActiveOrg } from '../config/store.js';
import { createCliClient } from '../core/client.js';
import { findCredential } from '../core/fetch.js';
import { setActiveOrganization } from '../core/organizations.js';
import { getErrorMessage } from '../ui/format.js';
import { App } from './app.js';

export async function launchTui(): Promise<void> {
  initConfigIfNeeded();

  const credential = findCredential();
  if (!credential) {
    console.error(`\n  ${chalk.red('Not logged in.')} Run: ${chalk.bold(`${cliName()} login`)}\n`);
    process.exit(1);
  }

  const baseUrl = getApiUrl();

  if ('apiKey' in credential) {
    const org = getActiveOrg();
    const client = createCliClient(baseUrl, { apiKey: credential.apiKey });
    render(<App client={client} env={getActiveEnv()} orgName={org?.name ?? 'API Key'} />);
    return;
  }

  const org = getActiveOrg();
  if (!org) {
    console.error(`\n  ${chalk.red('No organization selected.')} Run: ${chalk.bold(`${cliName()} org select`)}\n`);
    process.exit(1);
  }

  try {
    await setActiveOrganization(org.id);
  } catch (err) {
    console.error(`\n  ${chalk.red('Could not switch to the active organization.')} ${getErrorMessage(err)}`);
    console.error(`  Try: ${chalk.bold(`${cliName()} org select`)} or ${chalk.bold(`${cliName()} login`)}\n`);
    process.exit(1);
  }

  const client = createCliClient(baseUrl, { cookie: credential.cookie });
  render(<App client={client} env={getActiveEnv()} orgName={org.name} />);
}
