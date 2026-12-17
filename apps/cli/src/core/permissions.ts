import { cliName } from '@repo/cli-core/cli-name';
import { getConnectionMode, getEnvApiKey, getProcessApiKey } from '../config/env.js';
import { getActiveOrg, getSession, isApiKeySession } from '../config/store.js';
import { fail } from '../ui/format.js';

export function isSupplier(tenantType: string | undefined): boolean {
  if (!tenantType) return false;
  return tenantType === 'SupplyCustomer';
}

// Gate on the server's resource:action key, never the role name: the API reports "Managed role" for
// private-catalog assignments and custom roles carry arbitrary names.
export function requireManagePermission(permission: string): void {
  if (getConnectionMode() === 'bridge' || isApiKeySession(getSession()) || getProcessApiKey() || getEnvApiKey()) {
    return;
  }

  const org = getActiveOrg();
  if (!org || !org.permissions) {
    fail(`No active organization. Run: ${cliName()} org select`);
  }
  if (!org.permissions.includes(permission)) {
    fail('This command requires Admin role or higher');
  }
}
