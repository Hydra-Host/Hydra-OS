import type { CronStateSnapshot } from '../admin/cron-state.js';
import { sleep } from '../common/async/abortable';
import { withTimeout } from '../common/async/with-timeout';
import { getErrorMessage } from '../common/error-utils';
import { setBootReadinessFindings } from '../composition/boot-readiness-holder.js';
import type { DhcpRuntimeConfig } from '../dhcp/dhcp.config.js';
import type { DnsConfig } from '../dns/dns.config.js';
import { getDiscoveryFileConfig } from '../download/discovery.config.js';
import { getIpxeConfig } from '../ipxe/ipxe.config.js';
import {
  type DeviceCredentialResolver,
  configureDeviceCredentialResolver,
} from '../monitoring/common/device-credential-resolver.service.js';
import { getStorageConfig } from '../sync/sync.config.js';

import { IPXE_VALID_ARCHES } from '../tftp/tftp-dyn-file.js';
import type { TftpServerLike } from '../tftp/tftp-server.port.js';
import { getTftpConfig } from '../tftp/tftp.config.js';

import { assertChainReachability } from './chain-reachability-assert.js';
import { assertDiscoveryImages } from './discovery-image-assert.js';
import { realFileExists, realReadTextFile } from './fs-io.js';
import { assertIpxeBuilds } from './ipxe-build-assert.js';
import { resolveListenHost } from './listen-target.js';
import type { BackgroundService, StartupOrchestrator } from './orchestrator.js';
import type { AppConfig, StartupLogger, SyncConfig, TftpConfig } from './startup-deps.types.js';

export interface ZoneCryptoBootstrapLike {
  // Resolves true only when the zone keypair snapshot was set; any other value counts as not loaded.
  run(): Promise<unknown>;
}

export interface ZoneCryptoBootstrapDeps {
  // The signal aborts when the service stops; an attempt that honours it returns promptly.
  createBootstrap(jobId: string, signal?: AbortSignal): ZoneCryptoBootstrapLike;
  // the bootstrap cache is a process-lifetime Redis client; without releasing it the socket and
  // ioredis' reconnect timer keep the event loop referenced past shutdown.
  closeCache?(): Promise<void>;
  // Absent means zone crypto is not required: one bootstrap attempt, no retry and no reminder.
  isRequired?(): boolean;
  isLoaded?(): boolean;
  retryDelayMs?: number;
  reminderIntervalMs?: number;
}

export const ZONE_CRYPTO_BOOTSTRAP_RETRY_MS = 60_000;
export const ZONE_CRYPTO_REMINDER_INTERVAL_MS = 60_000;
// How long stop() waits for an in-flight attempt to return. Past it, stop() returns and the cache
// closes when the attempt does, so a request already sent can still finish and persist its result.
export const ZONE_CRYPTO_BOOTSTRAP_STOP_WAIT_MS = 10_000;

export interface CronSupervisorLike {
  startAll(): Promise<void>;
  stopAll(): Promise<void>;
  states(): readonly CronStateSnapshot[];
}

export type { TftpServerLike };

export interface TftpServerDeps {
  config: TftpConfig;
  createManager(jobId: string): TftpServerLike;
}

export interface DnsServerDeps {
  config: DnsConfig;
  createService(): BackgroundService;
}

export interface DhcpServerDeps {
  config: DhcpRuntimeConfig;
  createService(): BackgroundService;
}

export interface DeviceCredentialResolverDeps {
  builder: () => DeviceCredentialResolver;
}

export interface SyncBlockingDeps {
  syncConfig: SyncConfig;
  validateHttpsConfig(cfg: SyncConfig): void;
  appConfig: AppConfig;
  syncDiscoveryImages?(jobId: string): Promise<void>;
}

export interface AgentUnitRenderStartupBlockingDeps {
  renderAgentUnitAtStartup(jobId: string): Promise<void>;
}

export function zoneCryptoBootstrap(deps: ZoneCryptoBootstrapDeps, logger: StartupLogger): BackgroundService {
  const controller = new AbortController();
  let reminder: NodeJS.Timeout | undefined;
  const clearReminder = (): void => {
    if (reminder !== undefined) {
      clearInterval(reminder);
      reminder = undefined;
    }
  };
  let running: Promise<void> | undefined;
  return {
    name: 'zone_crypto_bootstrap',
    start: async (jobId: string): Promise<void> => {
      const { signal } = controller;
      const required = deps.isRequired?.() ?? false;
      if (required) {
        reminder = setInterval(() => {
          if (!(deps.isLoaded?.() ?? false)) {
            logger.error(
              'zone_crypto not loaded (reason=zone_crypto_required): inbound job processing stays paused. ' +
                'Restore the zone keypair cache (hub backup), or deploy a new registration token to re-enroll',
              { jobId },
            );
          }
        }, deps.reminderIntervalMs ?? ZONE_CRYPTO_REMINDER_INTERVAL_MS);
        reminder.unref();
      }
      let finished = (): void => undefined;
      running = new Promise<void>((resolve) => {
        finished = resolve;
      });
      try {
        while (!signal.aborted) {
          let loaded = false;
          try {
            const service = deps.createBootstrap(jobId, signal);
            loaded = (await service.run()) === true;
          } catch (exc) {
            logger.warn(`Zone crypto bootstrap task failed: ${getErrorMessage(exc)}`, { jobId });
          }
          if (loaded || !required || signal.aborted) break;
          await sleep(deps.retryDelayMs ?? ZONE_CRYPTO_BOOTSTRAP_RETRY_MS, signal);
        }
      } finally {
        clearReminder();
        finished();
      }
    },
    stop: async (jobId: string): Promise<void> => {
      controller.abort();
      clearReminder();
      // Close the cache only once no attempt can touch it: a read on a closed client would reopen it.
      const closeCache = async (): Promise<void> => {
        try {
          await deps.closeCache?.();
        } catch (exc) {
          logger.warn(`Zone crypto bootstrap cache close failed: ${getErrorMessage(exc)}`, { jobId });
        }
      };
      if (running !== undefined) {
        const returned = await withTimeout(
          running.then(() => true),
          ZONE_CRYPTO_BOOTSTRAP_STOP_WAIT_MS,
        );
        if (returned === null) {
          logger.warn(
            'Zone crypto bootstrap attempt still running at stop; its cache closes when the attempt returns',
            {
              jobId,
            },
          );
          void running.then(closeCache);
          return;
        }
      }
      await closeCache();
    },
  };
}

export interface BuildStartupOrchestratorArgs {
  orchestrator: StartupOrchestrator;
  logger: StartupLogger;
  agentUnitRenderStartup: AgentUnitRenderStartupBlockingDeps;
  sync: SyncBlockingDeps;
  zoneCryptoBootstrap: ZoneCryptoBootstrapDeps;
  deviceCredentialResolver: DeviceCredentialResolverDeps;
  dnsServer: DnsServerDeps;
  dhcpServer: DhcpServerDeps;
}

export function registerStartupTasks(jobId: string, args: BuildStartupOrchestratorArgs): void {
  const { orchestrator, logger, sync } = args;

  orchestrator.addPreludeBlockingTask({
    name: 'render_agent_unit_at_startup',
    run: async (taskJobId: string): Promise<void> => {
      await args.agentUnitRenderStartup.renderAgentUnitAtStartup(taskJobId);
    },
  });

  orchestrator.addPreludeBlockingTask({
    name: 'configure_device_credential_resolver',
    run: async (): Promise<void> => {
      configureDeviceCredentialResolver(args.deviceCredentialResolver.builder);
    },
  });

  orchestrator.addPreludeBlockingTask({
    name: 'assert_chain_reachability',
    run: async (taskJobId: string): Promise<void> => {
      const findings = assertChainReachability(
        {
          zctrlUrl: getIpxeConfig().zctrlUrl,
          listenHost: resolveListenHost(),
          // DNS enablement and advertisement (option 6) are hub-atom-driven and unknowable at
          // startup; false keeps this boot-time check conservative rather than assuming either.
          dnsEnabled: false,
          dnsAdvertised: false,
          tlsTerminated: (process.env.BRIDGE_TLS_TERMINATED ?? '').trim().toLowerCase() === 'true',
          // DHCP mode is atom-derived at runtime (the PXE-04 no-lease-authority check lives in
          // the atom mapper); assume AUTHORITATIVE for this startup check.
          dhcpMode: 'AUTHORITATIVE',
        },
        logger,
        {
          strict: (process.env.BRIDGE_CHAIN_REACHABILITY_STRICT ?? '').trim().toLowerCase() === 'true',
          jobId: taskJobId,
        },
      );
      setBootReadinessFindings('chain_reachability', findings);
    },
  });

  orchestrator.addPreludeBlockingTask({
    name: 'assert_ipxe_builds',
    run: async (taskJobId: string): Promise<void> => {
      const findings = await assertIpxeBuilds(
        {
          finalBuildsDir: getIpxeConfig().finalBuildsDir,
          architectures: [...IPXE_VALID_ARCHES],
          zctrlUrl: getIpxeConfig().zctrlUrl,
        },
        realFileExists,
        realReadTextFile,
        logger,
        {
          strict: (process.env.BRIDGE_IPXE_BUILDS_STRICT ?? '').trim().toLowerCase() === 'true',
          jobId: taskJobId,
          tftpEnabled: getTftpConfig().tftpEnabled,
        },
      );
      setBootReadinessFindings('ipxe_builds', findings);
    },
  });

  orchestrator.addBlockingTask({
    name: 'validate_sync_config',
    run: async (taskJobId: string): Promise<void> => {
      sync.validateHttpsConfig(sync.syncConfig);
      logger.info(`HTTPS layer config validated (OS_LAYER_URL=${sync.syncConfig.osLayerUrl})`, { jobId: taskJobId });
    },
  });

  const runDiscoveryImageAssert = async (taskJobId: string): Promise<void> => {
    const findings = await assertDiscoveryImages(
      {
        discoveryDir: getStorageConfig().hydraOsLiveHttpsDir,
        flavors: getDiscoveryFileConfig().flavors,
        architectures: getDiscoveryFileConfig().architectures,
      },
      realFileExists,
      logger,
      {
        strict: (process.env.BRIDGE_DISCOVERY_IMAGES_STRICT ?? '').trim().toLowerCase() === 'true',
        jobId: taskJobId,
      },
    );
    setBootReadinessFindings('discovery_images', findings);
  };

  if (sync.appConfig.zctrlSyncEnabled) {
    const syncDiscoveryImages = sync.syncDiscoveryImages;
    if (syncDiscoveryImages !== undefined) {
      const zctrlSyncService: BackgroundService = {
        name: 'bridge_sync',
        start: async (taskJobId: string): Promise<void> => {
          try {
            logger.info('Initiating zone controller sync background process', { jobId: taskJobId });
            await syncDiscoveryImages(taskJobId);
            logger.info('Zone controller sync completed successfully', { jobId: taskJobId });
          } catch (exc) {
            logger.warn(`Zone controller sync task failed: ${getErrorMessage(exc)}`, { jobId: taskJobId });
            return;
          }
          // Outside the sync catch so a BRIDGE_DISCOVERY_IMAGES_STRICT failure surfaces as a
          // bridge_sync task failure, not a sync error; strict=true cannot halt startup here.
          await runDiscoveryImageAssert(taskJobId);
        },
        stop: (): void => undefined,
      };
      orchestrator.addBackgroundService(zctrlSyncService);
    } else {
      logger.warn('Zone controller sync enabled but syncDiscoveryImages dependency is missing; task skipped', {
        jobId,
      });
    }
  } else {
    logger.info('Zone controller sync disabled via BRIDGE_SYNC_ENABLED=false', { jobId });
  }

  if (!sync.appConfig.zctrlSyncEnabled || sync.syncDiscoveryImages === undefined) {
    orchestrator.addBlockingTask({
      name: 'assert_discovery_images',
      run: runDiscoveryImageAssert,
    });
  }

  orchestrator.addBackgroundService(zoneCryptoBootstrap(args.zoneCryptoBootstrap, logger));

  // Both always registered — no env-gated disabled path: until hub atoms arrive
  // (or while they say disabled) nothing binds and no packets are served.
  orchestrator.addBackgroundService(args.dnsServer.createService());
  orchestrator.addBackgroundService(args.dhcpServer.createService());
}
