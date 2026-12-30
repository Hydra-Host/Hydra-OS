import { Test, TestingModule } from '@nestjs/testing';
import {
  DeviceSecretActorType,
  DeviceSecretAuditEventType,
  DeviceSecretKind,
  DeviceSecretPurpose,
} from '@repo/database';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { Buffer } from 'node:buffer';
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
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { DiscoveryIngressService } from '../../discovery/discovery-ingress.service';
import { JobLogWriterService } from '../../job-logs/job-log-writer.service';
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { ZctrlResultsConsumer, type ProcessableJob } from '../zctrl-results.consumer';
import { TestableConsumer, zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

describe('ZctrlResultsConsumer — secret.revealed audit', () => {
  let consumer: TestableConsumer;
  let auditRecord: Mock;
  let redisSet: Mock;
  let findFirst: Mock;
  let isZoneEnrolled: Mock;
  let openZctrlToHub: Mock;

  beforeEach(async () => {
    auditRecord = vi.fn().mockResolvedValue(undefined);
    redisSet = vi.fn().mockResolvedValue('OK');
    isZoneEnrolled = vi.fn().mockResolvedValue(false);
    openZctrlToHub = vi.fn();
    findFirst = vi.fn().mockResolvedValue({
      purpose: DeviceSecretPurpose.BMC,
      kind: DeviceSecretKind.USER,
      version: 4,
      payload: { zoneId: 'zone-9' },
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        zctrlQueueServiceProvider(),
        {
          provide: DeviceTelemetrySync,
          useValue: createDeviceTelemetrySyncMock(),
        },
        { provide: ZctrlResultsConsumer, useClass: TestableConsumer },
        { provide: JobLogWriterService, useValue: { write: vi.fn() } },
        {
          provide: SealedEnvelopeService,
          useValue: { isZoneEnrolled, openZctrlToHub },
        },
        {
          provide: PrismaClient,
          useValue: {
            device: { findUnique: vi.fn().mockResolvedValue({ zoneId: 'zone-9' }) },
            deviceSecretAuditEvent: { findFirst },
          },
        },
        {
          provide: REDIS_CONFIG,
          useValue: { host: 'localhost', port: 6379, password: '', tls: false, url: '', username: '' },
        },
        { provide: REDIS_CLIENT, useValue: { set: redisSet, get: vi.fn(), del: vi.fn() } },
        {
          provide: ZoneCryptoConfig,
          useValue: { privateKey: Buffer.from('0123456789abcdef0123456789abcdef', 'utf8') },
        },
        { provide: DiscoveryIngressService, useValue: { handleDiscoveryComplete: vi.fn() } },
        { provide: ZctrlNetworkScanService, useValue: { storeScanResult: vi.fn() } },
        { provide: DeviceTestRunsService, useValue: { update: vi.fn() } },
        { provide: SanitizationReportService, useValue: { createFromStepResult: vi.fn() } },
        { provide: QualifyOrchestrationService, useValue: { isQualifyDevice: vi.fn(), handleQualifyFailure: vi.fn() } },
        { provide: RenderRequestDispatcher, useValue: { dispatch: vi.fn() } },
        { provide: DeviceTokensService, useValue: { revokeHydraOsLiveTokensForDevice: vi.fn() } },
        { provide: RedisPubSubService, useValue: { publish: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: LifecycleInboundService,
          useValue: { applyStepResult: vi.fn(), applyJobCompleted: vi.fn(), applyPhoneHome: vi.fn() },
        },
        {
          provide: DeviceRecordPublisher,
          useValue: Object.assign(Object.create(DeviceRecordPublisher.prototype), { writeForDevice: vi.fn() }),
        },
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

    consumer = module.get(ZctrlResultsConsumer);
  });

  it('stashes the reply and records a DeviceSecretActorType.BRIDGE-actor REVEAL_DELIVERED correlated by requestId', async () => {
    const job: ProcessableJob = {
      id: 's1',
      name: 'secret.revealed',
      data: { zone_prefix: 'zone-9', request_id: 'req-7', device_id: 'dev-1', secret: { user: 'admin', pass: 'p' } },
    };

    await consumer.invoke(job);

    expect(redisSet).toHaveBeenCalledOnce();
    expect(findFirst).toHaveBeenCalledOnce();
    expect(auditRecord).toHaveBeenCalledOnce();
    const input = auditRecord.mock.calls[0][0];
    expect(input).toMatchObject({
      deviceId: 'dev-1',
      event: DeviceSecretAuditEventType.REVEAL_DELIVERED,
      purpose: DeviceSecretPurpose.BMC,
      kind: DeviceSecretKind.USER,
      version: 4,
      requestId: 'req-7',
      actor: { type: DeviceSecretActorType.BRIDGE, id: 'zone-9' },
    });
  });

  describe('zone-secret replies', () => {
    const ZONE = '00000000-0000-0000-0000-111111111111';
    const zoneReply = (zonePrefix: string | undefined, senderZoneId = ZONE): ProcessableJob => {
      openZctrlToHub.mockResolvedValue({
        zoneId: senderZoneId,
        plaintext: Buffer.from(
          JSON.stringify({
            ...(zonePrefix ? { zone_prefix: zonePrefix } : {}),
            request_id: 'req-z',
            device_id: `zone-${ZONE}`,
            secret: { community: 'zbx' },
          }),
        ),
      });
      return { id: 'z1', name: 'secret.revealed', data: { envelope_v: 1 } };
    };

    it('stashes an enrolled zone’s own reply and records a zone-scoped DeviceSecretActorType.BRIDGE REVEAL_DELIVERED', async () => {
      isZoneEnrolled.mockResolvedValue(true);
      findFirst.mockResolvedValue({ zoneSecretPurpose: 'SNMP_DEFAULT', kind: DeviceSecretKind.USER, version: 2 });

      await consumer.invoke(zoneReply(ZONE));

      expect(redisSet).toHaveBeenCalledOnce();
      expect(redisSet.mock.calls[0][0]).toBe(`device-secret:reveal:zone-${ZONE}:req-z`);
      expect(auditRecord.mock.calls[0][0]).toMatchObject({
        zoneId: ZONE,
        event: DeviceSecretAuditEventType.REVEAL_DELIVERED,
        zoneSecretPurpose: 'SNMP_DEFAULT',
        version: 2,
        actor: { type: DeviceSecretActorType.BRIDGE, id: ZONE },
      });
    });

    it.each([
      ['a reply with no zone_prefix', undefined, true],
      ['another enrolled zone’s sealed reply naming itself', '00000000-0000-0000-0000-222222222222', true],
      ['a reply for an unenrolled zone', ZONE, false],
    ])('drops %s, stashing and auditing nothing', async (_label, zonePrefix, enrolled) => {
      isZoneEnrolled.mockResolvedValue(enrolled);

      await consumer.invoke(zoneReply(zonePrefix, zonePrefix ?? ZONE));

      expect(redisSet).not.toHaveBeenCalled();
      expect(auditRecord).not.toHaveBeenCalled();
    });
  });
});
