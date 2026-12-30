// Feeds the zone controller's golden secret.revealed plaintext (results-inbox-payloads-v1) through ZctrlResultsConsumer's sealed
// inbound path; the opener is stubbed to return the golden bytes, and the hub-only reveal stash is read back to compare.
import { Test } from '@nestjs/testing';
import { DeviceSecretAuditEventType } from '@repo/database';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { Buffer } from 'node:buffer';
import { REDIS_CLIENT, REDIS_CONFIG } from 'src/common/redis';
import { loadZctrlWireVectors } from 'src/common/redis/__test__/zctrl-wire-vectors';
import { SealedEnvelopeService } from 'src/crypto/sealed-envelope.service';
import { revealRedisFake } from 'src/device-secret/__test__/reveal-redis.fake';
import { DeviceSecretAuditService } from 'src/device-secret/device-secret-audit.service';
import { consumeRevealStash } from 'src/device-secret/reveal-stash.crypto';
import { DeviceTestRunsService } from 'src/device-test-runs/device-test-runs.service';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { LifecycleInboundService } from 'src/lifecycle/inbound/lifecycle-inbound.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { SanitizationReportService } from 'src/sanitization-reports/sanitization-report.service';
import { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { DiscoveryIngressService } from '../../discovery/discovery-ingress.service';
import { JobLogWriterService } from '../../job-logs/job-log-writer.service';
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { RESULT_JOB_NAME } from '../../types/queue.types';
import { ZctrlResultsConsumer } from '../zctrl-results.consumer';
import { TestableConsumer, zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

const corpus = loadZctrlWireVectors(
  'results-inbox-payloads-v1',
  '0471d48fb93ff1d8ac807a4d96cc70b4561845b9c70272b6ce5cc35e5b4eaf8f',
  z.object({
    zone_id: z.string(),
    vectors: z.array(z.object({ name: z.string(), job_name: z.string(), bytes: z.string() })),
  }),
);

const SecretRevealedBytesSchema = z.object({
  request_id: z.string(),
  device_id: z.string(),
  zone_prefix: z.string(),
  secret: z.record(z.string()),
});

const HUB_PRIV = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');

async function makeConsumer(store: Map<string, string>, auditRecord: ReturnType<typeof vi.fn>) {
  const openZctrlToHub = vi.fn();
  const module = await Test.createTestingModule({
    providers: [
      { provide: ZctrlResultsConsumer, useClass: TestableConsumer },
      { provide: JobLogWriterService, useValue: { write: vi.fn() } },
      zctrlQueueServiceProvider(),
      { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
      { provide: SealedEnvelopeService, useValue: { isZoneEnrolled: vi.fn(async () => true), openZctrlToHub } },
      {
        provide: PrismaClient,
        useValue: {
          device: { findUnique: vi.fn(async () => ({ zoneId: corpus.zone_id })) },
          deviceSecretAuditEvent: {
            findFirst: vi.fn(async () => ({
              purpose: null,
              kind: null,
              version: null,
              payload: { zoneId: corpus.zone_id },
            })),
          },
        },
      },
      {
        provide: REDIS_CONFIG,
        useValue: { host: 'localhost', port: 6379, password: '', tls: false, url: '', username: '' },
      },
      {
        provide: REDIS_CLIENT,
        useValue: {
          set: vi.fn(async (key: string, value: string) => {
            store.set(key, value);
            return 'OK';
          }),
          get: vi.fn(),
          del: vi.fn(),
        },
      },
      { provide: ZoneCryptoConfig, useValue: { privateKey: HUB_PRIV } },
      { provide: DiscoveryIngressService, useValue: { handleDiscoveryComplete: vi.fn() } },
      { provide: ZctrlNetworkScanService, useValue: { storeScanResult: vi.fn() } },
      { provide: DeviceTestRunsService, useValue: { update: vi.fn() } },
      { provide: SanitizationReportService, useValue: { createFromStepResult: vi.fn() } },
      { provide: QualifyOrchestrationService, useValue: { isQualifyDevice: vi.fn(), handleQualifyFailure: vi.fn() } },
      { provide: RenderRequestDispatcher, useValue: { dispatch: vi.fn() } },
      { provide: DeviceTokensService, useValue: { revokeHydraOsLiveTokensForDevice: vi.fn() } },
      { provide: RedisPubSubService, useValue: { publish: vi.fn(async () => undefined) } },
      {
        provide: LifecycleInboundService,
        useValue: { applyStepResult: vi.fn(), applyJobCompleted: vi.fn(), applyPhoneHome: vi.fn() },
      },
      { provide: DeviceRecordPublisher, useValue: { writeForDevice: vi.fn() } },
      { provide: DeviceSecretAuditService, useValue: { record: auditRecord } },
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
  const consumer: TestableConsumer = module.get(ZctrlResultsConsumer);
  return { consumer, openZctrlToHub };
}

describe('results-inbox-payloads-v1 golden corpus (hub secret.revealed consumer)', () => {
  const vectors = corpus.vectors.filter((v) => v.job_name === RESULT_JOB_NAME.SECRET_REVEALED);

  it('has a golden secret.revealed vector', () => {
    expect(vectors.length).toBeGreaterThan(0);
  });

  it.each(vectors.map((v) => [v.name, v] as const))('%s is stashed with its secret intact', async (_l, v) => {
    const golden = SecretRevealedBytesSchema.parse(JSON.parse(v.bytes));
    const store = new Map<string, string>();
    const auditRecord = vi.fn(async () => undefined);
    const { consumer, openZctrlToHub } = await makeConsumer(store, auditRecord);
    openZctrlToHub.mockResolvedValue({ zoneId: corpus.zone_id, plaintext: Buffer.from(v.bytes, 'utf8') });

    await consumer.invoke({ id: v.name, name: v.job_name, data: { envelope_v: 1 } });

    const read = await consumeRevealStash(
      revealRedisFake(store),
      HUB_PRIV,
      golden.device_id,
      golden.request_id,
      new Date(),
    );
    expect(read).toEqual({ kind: 'ready', secret: golden.secret });
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: golden.device_id,
        requestId: golden.request_id,
        event: DeviceSecretAuditEventType.REVEAL_DELIVERED,
      }),
    );
  });
});
