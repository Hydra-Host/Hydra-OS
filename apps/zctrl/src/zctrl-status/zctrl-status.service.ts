import type { z } from 'zod';

import { getBootReadinessFindings } from '../composition/boot-readiness-holder.js';
import { getDhcpStandbyHealth } from '../composition/dhcp-standby-health-holder.js';
import { getDiscoverySyncRecord } from '../composition/discovery-sync-holder.js';
import { countBootFindings } from '../diagnostics/boot-readiness.js';
import { projectDhcpStandbyHealth, sanitizeStatusError } from '../leader-election/dhcp-standby-health.projection.js';
import { getLeaderService } from '../leader-election/leader-election.service.js';
import { logDebug, logError, logInfo } from '../logger/logger.service.js';
import { getActiveZoneCryptoSnapshot } from '../zone-crypto/zone-crypto.service.js';

import { getZctrlSshConfig } from './zctrl-ssh.config.js';
import type {
  dhcpPrimaryInterfaceSchema,
  discoverySyncStatusSchema,
  zoneControllerStatusResponseSchema,
} from './zctrl-status.schema.js';
import { getZctrlVersion } from './zctrl.config.js';

const APP_CLASS_NAME = 'services-bridge-status';

export class ZctrlStatusServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZctrlStatusServiceError';
  }
}

export type DiscoverySyncStatusPayload = z.infer<typeof discoverySyncStatusSchema>;
export type DhcpPrimaryInterfacePayload = z.infer<typeof dhcpPrimaryInterfaceSchema>;

export type ZctrlStatusPayload = z.infer<typeof zoneControllerStatusResponseSchema>;

// Preserves the "always a string, never null" wire contract; NOT a real key — must never appear in bridge_pubkeys.
export const PUBKEY_UNAVAILABLE = 'Not available';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ZctrlStatusService {
  constructor(private readonly jobId: string = '') {}

  async getZctrlStatus(currentZctrlUrl: string, quiet = false): Promise<ZctrlStatusPayload> {
    try {
      await logDebug(`Getting zone controller status for URL: ${currentZctrlUrl}, quiet: ${quiet}`, {
        jobId: this.jobId,
        appClassName: APP_CLASS_NAME,
      });
      if (!quiet) {
        await logInfo('Getting zone controller status information', {
          jobId: this.jobId,
          appClassName: APP_CLASS_NAME,
        });
      }

      await logDebug('Retrieving local pubkey', { jobId: this.jobId, appClassName: APP_CLASS_NAME });
      const localPubkey = await this.getLocalPubkey(quiet);
      const pubkeys = localPubkey && localPubkey !== PUBKEY_UNAVAILABLE ? [localPubkey] : [];
      await logDebug(`Local pubkey retrieved: ${pubkeys.length} keys found`, {
        jobId: this.jobId,
        appClassName: APP_CLASS_NAME,
      });

      const payload: ZctrlStatusPayload = {
        bridge_pubkeys: pubkeys,
        bridge_url: currentZctrlUrl,
        version: getZctrlVersion(),
        readiness_error_count: countBootFindings(getBootReadinessFindings()).error,
        leader_election: null,
        primary_interface: null,
        zone_crypto_loaded: getActiveZoneCryptoSnapshot() !== null,
      };

      try {
        const leaderService = getLeaderService();
        if (leaderService) {
          const info = await leaderService.getLeaderInfo();
          payload.leader_election = info as unknown as Record<string, unknown>;
        }
      } catch (error) {
        if (!quiet) {
          await logDebug(`Could not get leader info: ${errorText(error)}`, {
            jobId: this.jobId,
            appClassName: APP_CLASS_NAME,
          });
        }
      }

      try {
        const standby = getDhcpStandbyHealth();
        if (standby !== null) {
          payload.dhcp_standby_health = projectDhcpStandbyHealth(standby);
          payload.primary_interface = standby.primaryInterface;
        }
      } catch (error) {
        if (!quiet) {
          await logDebug(`Could not get DHCP standby health: ${errorText(error)}`, {
            jobId: this.jobId,
            appClassName: APP_CLASS_NAME,
          });
        }
      }

      const discoverySync = getDiscoverySyncRecord();
      if (discoverySync !== null) {
        payload.discovery_sync = {
          at: discoverySync.at,
          outcome: discoverySync.outcome,
          error: sanitizeStatusError(discoverySync.error),
          base_url: discoverySync.baseUrl,
          version: discoverySync.version,
          flavors: [...discoverySync.flavors],
        };
      }

      if (!quiet) {
        await logInfo(`Zone controller status compiled: ${pubkeys.length} pubkeys found`, {
          jobId: this.jobId,
          appClassName: APP_CLASS_NAME,
        });
      }

      return payload;
    } catch (error) {
      await logError(`Error getting zone controller status: ${errorText(error)}`, {
        jobId: this.jobId,
        appClassName: APP_CLASS_NAME,
      });
      throw new ZctrlStatusServiceError(`Failed to get zone controller status: ${errorText(error)}`);
    }
  }

  async getLocalPubkey(quiet = false): Promise<string | null> {
    if (!quiet) {
      await logInfo('Reading local pubkey from templated SSH key files', {
        jobId: this.jobId,
        appClassName: APP_CLASS_NAME,
      });
    }

    try {
      const sshSecrets = await getZctrlSshConfig(this.jobId);
      const pubkey = sshSecrets.publicKey.trim();

      if (!quiet) {
        await logInfo(`Local pubkey retrieved - Fingerprint: ${sshSecrets.fingerprint}`, {
          jobId: this.jobId,
          appClassName: APP_CLASS_NAME,
        });
      }

      return pubkey;
    } catch (error) {
      await logError(
        `SSH keys not available; BRIDGE_SSH_PRIVKEY_PATH unset or key files missing: ${errorText(error)}`,
        { jobId: this.jobId, appClassName: APP_CLASS_NAME },
      );
      return PUBKEY_UNAVAILABLE;
    }
  }
}

export async function createZctrlStatusService(jobId = ''): Promise<ZctrlStatusService> {
  return new ZctrlStatusService(jobId);
}
