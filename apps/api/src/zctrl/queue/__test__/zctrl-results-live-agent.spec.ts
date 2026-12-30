// The results consumer hands agent.session events and failed steps that carry live agent signals to the alert
// service, and still works where no alert service is bound.
import { Test, TestingModule } from '@nestjs/testing';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { REDIS_CLIENT, REDIS_CONFIG } from 'src/common/redis';
import { SealedEnvelopeService } from 'src/crypto/sealed-envelope.service';
import { DeviceSecretAuditService } from 'src/device-secret/device-secret-audit.service';
import { DeviceTestRunsService } from 'src/device-test-runs/device-test-runs.service';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { LifecycleInboundService } from 'src/lifecycle/inbound/lifecycle-inbound.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { SanitizationReportService } from 'src/sanitization-reports/sanitization-report.service';
import { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { DiscoveryIngressService } from '../../discovery/discovery-ingress.service';
import { JobLogWriterService } from '../../job-logs/job-log-writer.service';
import { ZctrlCommissioningService } from '../../lifecycle/commissioning.service';
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { LiveAgentAlertService } from '../../live-agent/live-agent-alert.service';
import { ZctrlResultsConsumer } from '../zctrl-results.consumer';
import { zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

const DEVICE_UUID = '550e8400-e29b-41d4-a716-446655440042';
const ZONE = '00000000-0000-0000-0000-111111111111';

function agentSession(overrides: Record<string, unknown> = {}) {
  return {
    name: 'agent.session',
    data: {
      device_id: DEVICE_UUID,
      zone_prefix: ZONE,
      zctrl_instance_id: 'zc-a',
      kind: 'close',
      peer_ip: '10.9.0.7',
      boot_id: null,
      plan_id: null,
      reason: null,
      timestamp: 1_767_225_600,
      ...overrides,
    },
  };
}

const SIGNALS = {
  trigger: 'never_connected',
  since_ms: 1_767_225_600_000,
  live_ip: '10.9.0.7',
  reachable: true,
  session_attempts: 0,
  rejected_attempts: 0,
  bmc_power: 'on',
  rebooted: false,
};

async function consumerWith(alerts: { recordSession: ReturnType<typeof vi.fn>; onStepFailed: ReturnType<typeof vi.fn> } | null) {
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      zctrlQueueServiceProvider(),
      {
        provide: DeviceTelemetrySync,
        useValue: createDeviceTelemetrySyncMock(),
      },
      ZctrlResultsConsumer,
      { provide: JobLogWriterService, useValue: { write: vi.fn() } },
      {
        provide: SealedEnvelopeService,
        useValue: { isZoneEnrolled: vi.fn().mockResolvedValue(false), openZctrlToHub: vi.fn() },
      },
      {
        provide: PrismaClient,
        useValue: { device: { findUnique: vi.fn().mockResolvedValue({ id: DEVICE_UUID, zoneId: ZONE }) } },
      },
      ...(alerts === null ? [] : [{ provide: LiveAgentAlertService, useValue: alerts }]),
      {
        provide: REDIS_CONFIG,
        useValue: { host: 'localhost', port: 6379, password: '', tls: false, url: '', username: '' },
      },
      { provide: REDIS_CLIENT, useValue: { set: vi.fn(), get: vi.fn(), del: vi.fn() } },
      { provide: ZoneCryptoConfig, useValue: { privateKey: null } },
      { provide: DiscoveryIngressService, useValue: { handleDiscoveryComplete: vi.fn() } },
      { provide: ZctrlNetworkScanService, useValue: { storeScanResult: vi.fn() } },
      { provide: DeviceTestRunsService, useValue: { update: vi.fn() } },
      { provide: SanitizationReportService, useValue: { createFromStepResult: vi.fn() } },
      { provide: ZctrlCommissioningService, useValue: { enqueueQualifyProvision: vi.fn() } },
      {
        provide: QualifyOrchestrationService,
        useValue: { isQualifyDevice: vi.fn().mockResolvedValue(false), handleQualifyFailure: vi.fn() },
      },
      { provide: RenderRequestDispatcher, useValue: { dispatch: vi.fn() } },
      {
        provide: DeviceTokensService,
        useValue: { revokeHydraOsLiveTokensForDevice: vi.fn().mockResolvedValue(undefined) },
      },
      { provide: RedisPubSubService, useValue: { publish: vi.fn().mockResolvedValue(undefined) } },
      {
        provide: LifecycleInboundService,
        useValue: { applyStepResult: vi.fn(), applyJobCompleted: vi.fn(), applyPhoneHome: vi.fn() },
      },
      {
        provide: DeviceRecordPublisher,
        useValue: Object.assign(Object.create(DeviceRecordPublisher.prototype), {
          writeForDevice: vi.fn().mockResolvedValue({ written: true }),
        }),
      },
      { provide: DeviceSecretAuditService, useValue: { record: vi.fn().mockResolvedValue(undefined) } },
      {
        provide: 'LoggerServiceZctrlResultsConsumer',
        useValue: {
          log: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
          verbose: vi.fn(),
          setContext: vi.fn().mockReturnThis(),
        },
      },
    ],
  }).compile();
  const consumer = module.get(ZctrlResultsConsumer);
  return {
    consumer,
    processResult: (consumer as unknown as { processResult: (job: unknown) => Promise<void> }).processResult.bind(consumer),
  };
}

function gate(consumer: ZctrlResultsConsumer, outcome: 'proceed' | 'reject') {
  return vi.spyOn(consumer as unknown as { assertPlanMatchesDevice: () => Promise<string> }, 'assertPlanMatchesDevice').mockResolvedValue(outcome);
}

function failedWait() {
  return {
    name: 'job.result',
    data: {
      plan_id: 'plan-1',
      step_name: 'wait_for_brokkr_live',
      status: 'failed',
      device_id: DEVICE_UUID,
      zone_prefix: ZONE,
      event_type: 'job_failed',
      action_type: 'provision',
      result: { os_ready: false, live_agent_signals: SIGNALS },
      error: { message: 'Hydra OS Live did not become ready' },
      timestamp: 1_767_225_600,
    },
  };
}

describe('ZctrlResultsConsumer — live agent sessions and alerts', () => {
  let alerts: { recordSession: ReturnType<typeof vi.fn>; onStepFailed: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    alerts = { recordSession: vi.fn(async () => 'recorded'), onStepFailed: vi.fn(async () => {}) };
  });

  it('records an agent session event through the alert service', async () => {
    const { processResult } = await consumerWith(alerts);

    await processResult(agentSession());

    expect(alerts.recordSession).toHaveBeenCalledExactlyOnceWith(agentSession().data);
  });

  it('acks a malformed agent session event without recording it', async () => {
    const { processResult } = await consumerWith(alerts);

    await processResult(agentSession({ kind: 'reopened' }));

    expect(alerts.recordSession).not.toHaveBeenCalled();
  });

  it('hands a failed step that carries live agent signals to the alert service once its plan matches the device', async () => {
    const { consumer, processResult } = await consumerWith(alerts);
    gate(consumer, 'proceed');

    await processResult(failedWait());

    expect(alerts.onStepFailed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ plan_id: 'plan-1', result: { os_ready: false, live_agent_signals: SIGNALS } }),
    );
  });

  it('never alerts on a failed step whose plan belongs to another device', async () => {
    const { consumer, processResult } = await consumerWith(alerts);
    gate(consumer, 'reject');

    await processResult(failedWait());

    expect(alerts.onStepFailed).not.toHaveBeenCalled();
  });

  it('acks agent session events on a hub without the alert service', async () => {
    const { processResult } = await consumerWith(null);

    await expect(processResult(agentSession())).resolves.toBeUndefined();
  });
});
