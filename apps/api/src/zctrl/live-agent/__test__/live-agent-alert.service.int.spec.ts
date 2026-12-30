// Live-DB proof that the unique index on plan, step and attempt keeps one graded alert row for a replayed or concurrent
// failed result. Needs DATABASE_URL at a migrated database; skipped otherwise.
import { createPrismaClientOptions } from '@repo/database';
import type { JobResultEnvelope } from '@repo/hub-zctrl-protocol';
import { randomUUID } from 'node:crypto';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LiveAgentAlertService } from '../live-agent-alert.service';

const connectionString = process.env.DATABASE_URL;

describe.skipIf(!connectionString)('LiveAgentAlertService (integration, live DB)', () => {
  let prisma: PrismaClient;
  let organizationId: string;
  let zoneId: string;
  let deviceId: string;

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString: connectionString! }));
    organizationId = (
      await prisma.organization.create({ data: { name: `it-live-agent-${randomUUID()}`, tenantType: 'SupplyCustomer' } })
    ).id;
    zoneId = (await prisma.zone.create({ data: { name: `z-${randomUUID().slice(0, 8)}`, organizationId } })).id;
    deviceId = (await prisma.device.create({ data: { name: `la-${randomUUID().slice(0, 8)}`, zoneId } })).id;
  });

  afterAll(async () => {
    await prisma.liveAgentAlert.deleteMany({ where: { deviceId } });
    await prisma.device.deleteMany({ where: { id: deviceId } });
    await prisma.zone.deleteMany({ where: { id: zoneId } });
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.$disconnect();
  });

  it('stores one alert for a failed attempt delivered three times at once and once more later', async () => {
    const service = new LiveAgentAlertService(prisma, { publish: vi.fn() } as unknown as NotificationPublisherService);
    const planId = randomUUID();
    const envelope: JobResultEnvelope = {
      plan_id: planId,
      step_name: 'wait_for_brokkr_live',
      status: 'failed',
      device_id: deviceId,
      zone_prefix: zoneId,
      event_type: 'job_failed',
      action_type: 'provision',
      attempt: 0,
      result: {
        live_agent_signals: {
          trigger: 'never_connected',
          since_ms: Date.now() - 600_000,
          live_ip: '10.9.0.7',
          reachable: true,
          session_attempts: 0,
          rejected_attempts: 0,
          bmc_power: 'on',
          rebooted: false,
        },
      },
    };

    await Promise.all([service.onStepFailed(envelope), service.onStepFailed(envelope), service.onStepFailed(envelope)]);
    await service.onStepFailed(envelope);

    await expect(prisma.liveAgentAlert.findMany({ where: { planId } })).resolves.toEqual([
      expect.objectContaining({ deviceId, zoneId, severity: 'SECURITY', attempt: 0 }),
    ]);
  });
});
