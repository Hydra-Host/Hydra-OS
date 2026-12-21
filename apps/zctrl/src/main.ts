// Shutdown contract: startServer's signal handlers own shutdown. Never call app.enableShutdownHooks() — Nest's hooks install competing SIGTERM/SIGINT listeners and process.exit(0), racing the explicit `await shutdownTrigger; await app.close()` sequence below.
import 'reflect-metadata';

// OTel init MUST be the first app import: require-patch instrumentation only covers modules loaded after it, and SWC hoists all static imports. Guarded by telemetry-import-order.spec.ts.
import './telemetry/init';

import { applyEnvPreboot } from './startup/env-preboot';
applyEnvPreboot();

// Must run before AppModule loads: TelegrafModule.forRoot reads the factory handle at @Module decorator time. AppModule is dynamically imported in startProductionServer so SWC's require-hoisting can't evaluate it before this call.
import { configureTelegrafForZctrl } from './composition/telegraf-wiring';
configureTelegrafForZctrl();

// Route @repo/agent-channel-server logs (gRPC server/transport/config) into the app logger.
import { wireAgentChannelLogger } from './composition/agent-channel-logging';
wireAgentChannelLogger();

import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { shutdownTelemetry } from '@repo/telemetry';
import { armShutdownWatchdog } from '@repo/utils';

import { getErrorMessage } from './common/error-utils';
import { buildStartupArgs } from './composition/startup-args';
import { NIL_JOB_ID } from './constants';
import { logError, logInfo, logWarning } from './logger/logger.service';
import { syncLogError, syncLogInfo } from './logger/sync-log';
import { getZctrlVersion } from './zctrl-status/zctrl.config';

import { activeResourceCount, describeActiveHandles } from './startup/active-handles';
import type { StartupOrchestrator } from './startup/orchestrator';
import { setupProcessExceptionHandler } from './startup/process-exception-handler';
import type { RunStartupArgs } from './startup/run-startup';
import { runStartup } from './startup/run-startup';
import { startServer, type SyncLogger } from './startup/start-server';
import { VrrpReconcilerService } from './vrrp/vrrp-reconciler.service';

import { describeClientBindingMode, resolveClientBindingMode } from './device-record/client-device-binding';
import { describeBootIntentMode, resolveBootIntentMode } from './device-record/token-bearing-guard';
import { resolveListenHost, resolveListenPort, resolveTrustProxy } from './startup/listen-target';
export {
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_TRUSTED_PROXIES,
  resolveListenHost,
  resolveListenPort,
  resolveTrustProxy,
} from './startup/listen-target';

export type OrchestratorGateDecision = 'enabled' | 'degraded' | 'unset';

export function orchestratorGateDecision(env: NodeJS.ProcessEnv = process.env): OrchestratorGateDecision {
  const raw = env.BRIDGE_ORCHESTRATOR_ENABLED;
  if (raw === undefined) return 'unset';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return 'enabled';
  if (normalized === 'false') return 'degraded';
  return 'unset';
}

export function isOrchestratorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return orchestratorGateDecision(env) === 'enabled';
}

export class OrchestratorGateUnsetError extends Error {
  constructor(rawValue: string | undefined) {
    const observed = rawValue === undefined ? '(unset)' : JSON.stringify(rawValue);
    super(
      `BRIDGE_ORCHESTRATOR_ENABLED is ${observed} — the production entrypoint requires an ` +
        'explicit decision. Set =true to run Phase 1 + Phase 2 startup tasks, or =false for ' +
        'degraded HTTP-only mode (no leader-election / BullMQ / gRPC / SNMP / TFTP / cron / ' +
        'telegraf / agent-unit-render / sync-config validation).',
    );
    this.name = 'OrchestratorGateUnsetError';
  }
}

export async function startProductionServer(
  shutdownTrigger: Promise<void>,
  deps: {
    createApp?: () => Promise<INestApplication>;
    env?: NodeJS.ProcessEnv;
    startupArgsFactory?: (env: NodeJS.ProcessEnv) => RunStartupArgs;
    runStartup?: (jobId: string, args: RunStartupArgs) => Promise<StartupOrchestrator>;
  } = {},
): Promise<void> {
  const jobId = NIL_JOB_ID;
  const env = deps.env ?? process.env;

  const gate = orchestratorGateDecision(env);
  if (gate === 'unset') {
    throw new OrchestratorGateUnsetError(env.BRIDGE_ORCHESTRATOR_ENABLED);
  }
  // Before Nest DI: a bad PORT thrown there is logged by Nest's ExceptionHandler, which exits before startServer reports it.
  const host = resolveListenHost(env);
  const port = resolveListenPort(env);
  await logInfo(`zone controller version ${getZctrlVersion()}`, { jobId, appClassName: 'main' });

  const runStartupFn = deps.runStartup ?? runStartup;

  let orchestrator: StartupOrchestrator | null = null;
  if (gate === 'enabled') {
    const startupArgsFactory = deps.startupArgsFactory ?? buildStartupArgs;
    const args = startupArgsFactory(env);
    orchestrator = await runStartupFn(jobId, args);
    await logInfo('Startup tasks completed', { jobId });
  } else {
    await logInfo(
      'Startup orchestrator running in degraded HTTP-only mode via BRIDGE_ORCHESTRATOR_ENABLED=false (Phase 1 / Phase 2 tasks NOT executed)',
      { jobId },
    );
  }

  const createApp =
    deps.createApp ??
    (async (): Promise<INestApplication> => {
      const { AppModule } = await import('./app.module');
      const rootModule = await AppModule.withPluginBackends();
      // req.ip must be the client's IP from nginx's X-Forwarded-For (peer-IP resolution and initrd/chain ownership key off it);
      // trust only the co-located proxy (H17), since trusting every peer lets a direct caller forge req.ip.
      return NestFactory.create<NestFastifyApplication>(
        rootModule,
        new FastifyAdapter({ trustProxy: resolveTrustProxy(env) }),
        { bufferLogs: false },
      );
    });
  const app = await createApp();
  // Do NOT call app.enableShutdownHooks() — see file-level comment.

  const bindingNotice = describeClientBindingMode(resolveClientBindingMode(env));
  if (bindingNotice !== null) await logWarning(bindingNotice, { jobId, appClassName: 'main' });
  const intentNotice = describeBootIntentMode(resolveBootIntentMode(env));
  if (intentNotice !== null) await logWarning(intentNotice, { jobId, appClassName: 'main' });

  await app.listen(port, host);
  await logInfo(`zone controller listening on ${host}:${port}`, { jobId, appClassName: 'main' });
  await logInfo('Hydra OS Zone Controller application ready', { jobId });

  await shutdownTrigger;

  await logInfo('Initiating graceful shutdown', { jobId });

  try {
    await app.get(VrrpReconcilerService, { strict: false }).detachAll();
  } catch (exc) {
    await logError(`VRRP detach on shutdown failed: ${getErrorMessage(exc)}`, { jobId });
  }

  if (orchestrator !== null) {
    try {
      await orchestrator.stopAll(jobId);
    } catch (exc) {
      await logError(`Orchestrator stopAll failed: ${exc instanceof Error ? exc.message : String(exc)}`, { jobId });
    }
  }
  try {
    await app.close();
  } catch (exc) {
    await logError(`Graceful shutdown failed: ${exc instanceof Error ? exc.message : String(exc)}`, { jobId });
  }
  // Flush spans LAST so a slow OTLP backend can't widen the duplicate-IP window. Bounded (3s), fail-soft, no signal listeners.
  await shutdownTelemetry();
}

const signalLogger: SyncLogger = {
  info: (message: string): void => syncLogInfo(message, NIL_JOB_ID, 'main'),
  error: (message: string): void => syncLogError(message, NIL_JOB_ID, 'main'),
};

const HANDLE_PROBE_DELAY_MS = 2_000;
const SHUTDOWN_WATCHDOG_MS = 5_000;

// both unref'd: a drained loop exits before either fires, so an armed probe costs nothing and a
// fired one always names a real leak. No signal listeners here — startServer owns those.
function armPostShutdownWatchdog(): void {
  const probe = setTimeout(() => {
    syncLogError(`shutdown-probe: ${describeActiveHandles()}`, NIL_JOB_ID, 'main');
  }, HANDLE_PROBE_DELAY_MS);
  probe.unref();

  // Exits 0: the spoke's process-compose unit restarts on_failure.
  armShutdownWatchdog({
    deadlineMs: SHUTDOWN_WATCHDOG_MS,
    onDeadline: () => {
      syncLogError(
        `shutdown-watchdog: forced exit, ${activeResourceCount()} handles still referenced — ${describeActiveHandles()}`,
        NIL_JOB_ID,
        'main',
      );
    },
    exit: (code) => process.exit(code),
  });
}

async function bootstrap(): Promise<void> {
  // Late-bound so uncaughtException/unhandledRejection drives the same graceful shutdown as signals, then fails fast non-zero.
  let requestShutdown: (() => void) | null = null;

  setupProcessExceptionHandler(
    {
      error: (message: string): void => syncLogError(message, NIL_JOB_ID, 'process'),
    },
    {
      requestShutdown: (): void => requestShutdown?.(),
    },
  );

  await startServer({
    startProductionServer: (shutdownTrigger) => startProductionServer(shutdownTrigger),
    logger: signalLogger,
    onShutdownReady: (request) => {
      requestShutdown = request;
    },
  });

  armPostShutdownWatchdog();
}

if (require.main === module) {
  bootstrap().catch((exc: unknown) => {
    syncLogError(
      `Application failed to start: ${exc instanceof Error ? exc.message : String(exc)}`,
      NIL_JOB_ID,
      'main',
    );
    process.exit(1);
  });
}
