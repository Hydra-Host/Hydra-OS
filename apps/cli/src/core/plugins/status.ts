import type { PluginStatus } from '@repo/api-client';
import { cliName } from '@repo/cli-core/cli-name';
import type { CliApiClient } from '../client.js';

// the first hub release that serves GET /api/v1/plugins/status
export const PLUGIN_STATUS_MIN_HUB_VERSION = '1.6.0';

export async function getPluginStatus(client: CliApiClient, hubUrl: string): Promise<PluginStatus> {
  const result = await client.getPluginStatus().catch((): never => {
    throw new Error(
      `The hub at ${hubUrl} did not answer. Read its boot log. A contract binding problem stops the boot and prints the fix.`,
    );
  });

  if (result.status === 200) return result.body;
  if (result.status === 403) {
    throw new Error(
      `This hub shows plugin status only to the instance operator and staff. Log in with an account whose active organization is the operator organization, or with a staff account: ${cliName()} login`,
    );
  }
  // a hub older than the route answers 404, a status that the contract does not list
  const status: number = result.status;
  if (status === 404) {
    throw new Error(
      `This hub has no plugin status route. Upgrade the hub to ${PLUGIN_STATUS_MIN_HUB_VERSION} or later.`,
    );
  }
  throw new Error(`Failed to get plugin status (${status})`);
}
