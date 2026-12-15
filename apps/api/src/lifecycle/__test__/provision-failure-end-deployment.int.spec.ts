// Proves the failed-provision compensation ends the deployment, revokes its DEPLOYMENT_OS token and ends the
// reservation in one real transaction. Needs DATABASE_URL at a migrated database; skipped otherwise.
import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import {
  createPrismaClient,
  DeploymentType,
  DeviceRole,
  DeviceStatus,
  DeviceTokenAuditEventType,
  DeviceTokenContext,
  DeviceTokenRevocationReason,
  DeviceTokenStatus,
  type PrismaClient,
} from '@repo/database';
import { LIFECYCLE_SCHEDULED_QUEUE, LIFECYCLE_WATCHDOG_QUEUE } from '@repo/lifecycle';
import { randomUUID } from 'node:crypto';
import { ContextService } from 'src/common/context/context.service';
import { ConfigAtomWriter, REDIS_CLIENT } from 'src/common/redis';
import { DeviceSecretService } from 'src/device-secret/device-secret.service';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { HostPluginGateBus } from 'src/plugin-host/host-plugin-gate-bus';
import { PrismaClient as InjectedPrismaClient } from 'src/prisma/prisma.client';
import { ReservationsService } from 'src/reservations/reservations.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { ZctrlQueueService } from 'src/zctrl/queue/zctrl-queue.service';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ClusterNetworkService } from '../cluster-network.service';
import { DeviceLifecycleClaim } from '../device-lifecycle-claim';
import { LifecycleService } from '../lifecycle.service';
import { MaintenanceGateService } from '../maintenance-gate.service';
import { DeprovisionOperation } from '../operations/deprovision.operation';
import { PowerControlOperation } from '../operations/power-control.operation';
import { ProvisionOperation } from '../operations/provision.operation';
import { RebootOperation } from '../operations/reboot.operation';
import { ReprovisionOperation } from '../operations/reprovision.operation';

const connectionString = process.env.DATABASE_URL;

describe.skipIf(!connectionString)('LifecycleService failed-provision compensation (integration, live DB)', () => {
  const orgId = randomUUID();
  const userId = randomUUID();
  const zoneId = randomUUID();
  const writeForDevice = vi.fn().mockResolvedValue({ written: true });
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  let prisma: PrismaClient;
  let service: LifecycleService;
  let deviceId: string;
  let deploymentId: string;
  let reservationId: string;
  let tokenId: string;

  beforeAll(async () => {
    prisma = createPrismaClient({ connectionString: connectionString! });
    ActiveRecordRegistry.configureForTest(prisma, null);
    await prisma.organization.create({
      data: { id: orgId, name: `it-provision-failure-${orgId}`, tenantType: 'SupplyCustomer' },
    });
    await prisma.user.create({ data: { id: userId, email: `it-provision-failure-${userId}@example.com` } });
    await prisma.zone.create({ data: { id: zoneId, name: `it-provision-failure-${zoneId}`, organizationId: orgId } });
    const device = await prisma.device.create({
      data: {
        name: `it-provision-failure-${randomUUID()}`,
        role: DeviceRole.Server,
        status: DeviceStatus.ACTIVE,
        zoneId,
        supplierId: orgId,
        server: { create: {} },
      },
      include: { server: true },
    });
    deviceId = device.id;
    reservationId = (await prisma.reservation.create({ data: { reserverId: userId, customerId: orgId } })).id;
    deploymentId = (
      await prisma.deployment.create({
        data: {
          startDate: new Date(),
          type: DeploymentType.SELF_SERVICE,
          serverId: device.server!.id,
          reservationId,
          deployerId: userId,
          customerId: orgId,
        },
      })
    ).id;
    tokenId = (
      await prisma.deviceToken.create({
        data: {
          deviceId,
          deploymentId,
          context: DeviceTokenContext.DEPLOYMENT_OS,
          tokenHash: randomUUID(),
          displayId: 'it-provision-failure',
        },
      })
    ).id;

    const moduleRef = await Test.createTestingModule({
      providers: [
        LifecycleService,
        DeviceTokensService,
        { provide: NotificationPublisherService, useValue: { clearHref: vi.fn().mockResolvedValue(undefined) } },
        { provide: InjectedPrismaClient, useValue: prisma },
        { provide: ConfigService, useValue: { getOrThrow: () => 'it-provision-failure-pepper', get: () => undefined } },
        { provide: ContextService, useValue: { deviceIdentity: undefined, identity: undefined } },
        { provide: REDIS_CLIENT, useValue: {} },
        { provide: ConfigAtomWriter, useValue: { delKey: vi.fn() } },
        { provide: DeviceSecretService, useValue: {} },
        { provide: DeviceRecordPublisher, useValue: { writeForDevice } },
        { provide: PLUGIN_EVENT_BUS, useValue: { emit: vi.fn(), on: vi.fn(), off: vi.fn() } },
        { provide: HostPluginGateBus, useValue: { runGate: vi.fn(), register: vi.fn(), markFailClosed: vi.fn() } },
        { provide: getQueueToken(LIFECYCLE_SCHEDULED_QUEUE), useValue: {} },
        { provide: getQueueToken(LIFECYCLE_WATCHDOG_QUEUE), useValue: {} },
        { provide: RebootOperation, useValue: {} },
        { provide: PowerControlOperation, useValue: {} },
        { provide: DeprovisionOperation, useValue: {} },
        { provide: ReprovisionOperation, useValue: {} },
        { provide: ProvisionOperation, useValue: {} },
        { provide: ReservationsService, useValue: { endReservation: vi.fn() } },
        { provide: ClusterNetworkService, useValue: {} },
        { provide: MaintenanceGateService, useValue: {} },
        { provide: ZctrlQueueService, useValue: {} },
        { provide: DeviceContextService, useValue: {} },
        { provide: DeviceLifecycleClaim, useValue: {} },
        { provide: `LoggerService${LifecycleService.name}`, useValue: logger },
        { provide: `LoggerService${DeviceTokensService.name}`, useValue: logger },
      ],
    }).compile();
    service = moduleRef.get(LifecycleService);
  }, 60_000);

  afterAll(async () => {
    await prisma.deviceToken.deleteMany({ where: { deviceId } });
    await prisma.deployment.deleteMany({ where: { customerId: orgId } });
    await prisma.reservation.deleteMany({ where: { customerId: orgId } });
    await prisma.server.deleteMany({ where: { deviceId } });
    await prisma.device.deleteMany({ where: { zoneId } });
    await prisma.zone.deleteMany({ where: { id: zoneId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.organization.deleteMany({ where: { id: orgId } });
    ActiveRecordRegistry.configureForTest(null, null);
    await prisma.$disconnect();
  }, 60_000);

  it('ends the deployment and reservation and revokes the DEPLOYMENT_OS token as system', async () => {
    const jobId = randomUUID();

    const ended = await service['endProvisionRentalQuietly'](jobId, deviceId, deploymentId);

    expect(ended).toBe(true);
    const deployment = await prisma.deployment.findUniqueOrThrow({ where: { id: deploymentId } });
    expect(deployment.endDate).toBeInstanceOf(Date);
    const reservation = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    expect(reservation.endDate).toBeInstanceOf(Date);
    const token = await prisma.deviceToken.findUniqueOrThrow({ where: { id: tokenId } });
    expect(token.status).toBe(DeviceTokenStatus.REVOKED);
    expect(token.revokedReason).toBe(DeviceTokenRevocationReason.DEPLOYMENT_ENDED);
    const audit = await prisma.deviceTokenAuditEvent.findFirstOrThrow({
      where: { tokenId, event: DeviceTokenAuditEventType.REVOKED },
    });
    expect(audit.actor).toBe('system');
    expect(writeForDevice).toHaveBeenCalledTimes(1);
    expect(writeForDevice).toHaveBeenCalledWith(deviceId, { requestId: jobId });
  });
});
