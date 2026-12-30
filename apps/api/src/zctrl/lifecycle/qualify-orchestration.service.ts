import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JobStatus, JobType, ServerLifecycleStatus } from '@repo/database';
import { DeviceTelemetrySync, PHONE_HOME_OPERATION } from '@repo/lifecycle';
import { sleep } from '@repo/utils';
import type Redis from 'ioredis';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { REDIS_CLIENT } from 'src/common/redis';
import { REDIS_KEYS } from 'src/common/redis/redis-keys';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { SanitizationReportService } from 'src/sanitization-reports/sanitization-report.service';
import { commissionBootOptions, serverBootOptionsPatch } from 'src/utils/commission-job-payload';
import { z } from 'zod';
import { DeviceRecordPublisher } from '../device-record/device-record-publisher.service';
import type { ServerMutation } from '../discovery/collectors/collector.types';
import { ZctrlCommissioningService } from './commissioning.service';
import { ZctrlDeprovisionService } from './deprovision.service';
import { LifecyclePreparationService } from './lifecycle-preparation.service';

export const PHONE_HOME_STEP_NAME = 'phone_home';

const DEFAULT_QUALIFY_PHONE_HOME_WAIT_SECONDS = 1800;

// snake_case: this lands inside the zone-controller-owned plan JSON
export const PhoneHomeDeadlineSchema = z.object({
  deadline_at_ms: z.number().int().describe('Unix epoch milliseconds after which the phone-home wait counts as failed'),
  budget_ms: z.number().int().describe('Milliseconds the hub allowed for the installed OS to phone home'),
});
export type PhoneHomeDeadline = z.infer<typeof PhoneHomeDeadlineSchema>;

// a failed phone_home step keeps its deadline and names its cause the way the zone controller waits do, so the web reads one shape
export const PhoneHomeFailureSchema = PhoneHomeDeadlineSchema.extend({
  reason: z.object({
    code: z.string().describe('Boot code the failure names'),
    stage: z.string().nullable().describe('Always null: the hub-owned wait has no zone controller stage'),
    detail: z.string().describe('Operator-facing sentence without the code prefix'),
  }),
});
export type PhoneHomeFailure = z.infer<typeof PhoneHomeFailureSchema>;

@Injectable()
export class QualifyOrchestrationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly zctrlDeprovisionService: ZctrlDeprovisionService,
    private readonly zctrlCommissioningService: ZctrlCommissioningService,
    private readonly lifecyclePrep: LifecyclePreparationService,
    private readonly sanitizationReports: SanitizationReportService,
    private readonly configService: ConfigService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Logger(QualifyOrchestrationService.name)
    private readonly logger: LoggerService,
    private readonly deviceTelemetrySync: DeviceTelemetrySync,
    private readonly deviceRecordPublisher: DeviceRecordPublisher,
  ) {}

  async isQualifyDevice(deviceId: string): Promise<boolean> {
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId, role: null, deletedAt: null },
      select: { id: true },
    });
    return device !== null;
  }

  async handleDiscoveryCompleteForCommission(
    deviceId: string,
    zonePrefix: string,
    jobId: string,
    discovered: ServerMutation | null,
  ): Promise<void> {
    if (!(await this.isQualifyDevice(deviceId))) {
      return;
    }

    const reclaimed = await this.prisma.server.updateMany({
      where: { deviceId, lifecycleStatus: ServerLifecycleStatus.FAILED },
      data: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING },
    });
    let claimed = reclaimed.count === 1;
    if (!claimed) {
      const boot = await this.readCommissionBootOptions(deviceId);
      const created = await this.prisma.server.createMany({
        data: {
          deviceId,
          lifecycleStatus: ServerLifecycleStatus.PROVISIONING,
          ...serverBootOptionsPatch(boot),
          ...(discovered ?? {}),
        },
        skipDuplicates: true,
      });
      claimed = created.count === 1;
    }
    if (!claimed) {
      return;
    }

    // the commission wipe reported before this Server row existed; a lost audit row must not stall qualify
    try {
      await this.sanitizationReports.persistPending(deviceId);
    } catch (error) {
      this.logger.error(
        `Qualify: failed to persist held sanitization reports for device ${deviceId}: ${getErrorMessage(error)}`,
        undefined,
        jobId,
      );
    }

    this.logger.log(
      `Qualify: discovery complete for commissioning device ${deviceId} — enqueuing qualify provision`,
      jobId,
    );

    if (zonePrefix) {
      try {
        await this.prisma.device.updateMany({
          where: { id: deviceId, zoneId: null },
          data: { zoneId: zonePrefix },
        });
      } catch (error) {
        this.logger.warn(`Failed to set zoneId for device ${deviceId}: ${getErrorMessage(error)}`, jobId);
      }
    }
    this.deviceTelemetrySync.markDirty([deviceId]);

    try {
      const qualifyJobId = crypto.randomUUID();
      const enqueued = await this.zctrlCommissioningService.enqueueQualifyProvision(deviceId, qualifyJobId);
      if (!enqueued) return;
      this.logger.log(`Qualify provision enqueued for device ${deviceId} (jobId=${qualifyJobId})`, jobId);
    } catch (error) {
      this.logger.error(
        `Failed to enqueue qualify provision for device ${deviceId}: ${getErrorMessage(error)}`,
        undefined,
        jobId,
      );
      await this.handleQualifyFailure(deviceId, `Failed to enqueue qualify provision: ${getErrorMessage(error)}`);
    }
  }

  async handleDeviceProvisioned(deviceId: string): Promise<void> {
    if (!(await this.isQualifyDevice(deviceId))) {
      return;
    }

    // An INVENTORY/FAILED device re-PXEing and phoning home 'provisioned' must not re-enter the deprovision/wipe path.
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { server: { select: { lifecycleStatus: true } } },
    });
    const lifecycleStatus = device?.server?.lifecycleStatus ?? null;
    if (
      lifecycleStatus !== ServerLifecycleStatus.PROVISIONING &&
      lifecycleStatus !== ServerLifecycleStatus.PROVISIONED
    ) {
      return;
    }

    this.logger.log(`Qualify: device ${deviceId} reached provisioned — enqueuing deprovision`);

    try {
      if (!(await this.completePhoneHomeStep(deviceId))) {
        this.logger.warn(`Qualify: device ${deviceId} phoned home after its wait was failed; the failure stands`);
        return;
      }
    } catch (error) {
      this.logger.warn(`Qualify: failed to complete phone_home step for device ${deviceId}: ${getErrorMessage(error)}`);
    }

    try {
      const jobId = crypto.randomUUID();

      // the gpu-test scratch gate dates this wipe's report by this row; without it the device is rejected
      await this.prisma.job.create({
        data: {
          id: jobId,
          jobType: JobType.Deprovision,
          device: { connect: { id: deviceId } },
          job: {},
          status: JobStatus.Completed,
        },
      });
      await this.lifecyclePrep.prepareForDeprovision(deviceId, jobId);
      await this.zctrlDeprovisionService.deprovisionDevice(deviceId, jobId);
      this.logger.log(`Qualify: deprovision enqueued for device ${deviceId} (jobId=${jobId})`);
    } catch (error) {
      this.logger.error(`Qualify: failed to enqueue deprovision for device ${deviceId}: ${getErrorMessage(error)}`);
      await this.handleQualifyFailure(
        deviceId,
        `Failed to enqueue deprovision after provisioned: ${getErrorMessage(error)}`,
      );
    }
  }

  async handleQualifyDeprovisionComplete(deviceId: string, planId: string): Promise<void> {
    this.logger.log(`Qualify: deprovision complete for device ${deviceId} — promoting to marketplace`, planId);
    await this.promoteQualifyDevice(deviceId);
  }

  async promoteQualifyDevice(deviceId: string): Promise<void> {
    if (!(await this.isQualifyDevice(deviceId))) {
      return;
    }

    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { id: true, lastJobId: true, server: { select: { lifecycleStatus: true } } },
    });
    if (device?.server?.lifecycleStatus !== ServerLifecycleStatus.DEPROVISIONING) {
      return;
    }

    this.logger.log(`Qualify: promoting device ${deviceId} to marketplace`);

    try {
      const planId = device.lastJobId ?? '';

      // the annotation is informational: a redis hiccup here must not fail a device whose wipe just finished
      try {
        await this.updateStepOnPlan(deviceId, planId, 'device_promotion', 'Promote to marketplace', 'running');
      } catch (error) {
        this.logger.warn(
          `Qualify: could not record device_promotion running for ${deviceId}: ${getErrorMessage(error)}`,
        );
      }

      await this.prisma.device.update({
        where: { id: device.id },
        data: { lastJobId: planId, server: { update: { lifecycleStatus: ServerLifecycleStatus.INVENTORY } } },
      });

      try {
        await this.endQualifyDeployment(device.id);
      } catch (error) {
        this.logger.error(
          `Qualify: promotion committed but deployment teardown failed for ${deviceId} (manual cleanup): ${getErrorMessage(error)}`,
          undefined,
          planId,
        );
      }

      // the wipe is over, so its boot intent must not stay live until its ttl
      await this.deviceRecordPublisher.republishBestEffort(this.logger, device.id, 'qualify promotion', planId);

      try {
        await this.updateStepOnPlan(deviceId, planId, 'device_promotion', 'Promote to marketplace', 'complete');
      } catch (error) {
        this.logger.warn(
          `Qualify: could not record device_promotion complete for ${deviceId}: ${getErrorMessage(error)}`,
        );
      }
      this.logger.log(`Qualify: device ${deviceId} qualified — Server lifecycle set to inventory`, planId);
    } catch (error) {
      this.logger.error(`Qualify: failed to promote device ${deviceId}: ${getErrorMessage(error)}`);
      await this.handleQualifyFailure(deviceId, `Failed to promote after discovery: ${getErrorMessage(error)}`);
    }
  }

  // Once saga-driven the saga owns failures — clobbering in-flight state to FAILED here would permanently block promotion; saga/internal paths call `handleQualifyFailure` directly so they CAN fail from those states.
  async handleDiscoveryRunFailure(deviceId: string, reason: string): Promise<void> {
    if (!(await this.isQualifyDevice(deviceId))) {
      return;
    }
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { server: { select: { lifecycleStatus: true } } },
    });
    const lc = device?.server?.lifecycleStatus ?? null;
    if (
      lc === ServerLifecycleStatus.PROVISIONING ||
      lc === ServerLifecycleStatus.PROVISIONED ||
      lc === ServerLifecycleStatus.DEPROVISIONING
    ) {
      this.logger.warn(
        `Ignoring discovery run-failure for in-flight qualify device ${deviceId} (lifecycle=${lc}); the saga owns failures: ${reason}`,
      );
      return;
    }
    await this.handleQualifyFailure(deviceId, reason);
  }

  // Also reached from generic discovery/RunFailed paths — must never close a real customer deployment.
  async handleQualifyFailure(deviceId: string, reason: string): Promise<void> {
    if (!(await this.isQualifyDevice(deviceId))) {
      return;
    }
    // role stays null until Acknowledge, so isQualifyDevice can't distinguish in-flight from finished — never clobber INVENTORY back to FAILED on a late saga failure.
    const qualified = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { server: { select: { lifecycleStatus: true } } },
    });
    if (qualified?.server?.lifecycleStatus === ServerLifecycleStatus.INVENTORY) {
      this.logger.warn(`Qualify failure ignored for already-qualified device ${deviceId}: ${reason}`);
      return;
    }
    let teardownError: unknown = null;
    try {
      await this.endQualifyDeployment(deviceId);
    } catch (error) {
      teardownError = error;
      this.logger.error(
        `Qualify teardown failed for device ${deviceId}; deployment may need manual cleanup: ${getErrorMessage(error)}`,
      );
    }
    try {
      const failedReason = teardownError
        ? `${reason} (teardown also failed: ${getErrorMessage(teardownError)})`
        : reason;
      await this.prisma.device.update({
        where: { id: deviceId, deletedAt: null },
        data: {
          server: {
            upsert: {
              create: { lifecycleStatus: ServerLifecycleStatus.FAILED },
              update: { lifecycleStatus: ServerLifecycleStatus.FAILED },
            },
          },
        },
      });
      this.logger.error(`Qualify failed for device ${deviceId}: ${failedReason}`);
      await this.deviceRecordPublisher.republishBestEffort(this.logger, deviceId, 'qualify failed');
    } catch (error) {
      this.logger.warn(`Failed to mark device ${deviceId} FAILED: ${getErrorMessage(error)}`);
    }
    // a failed first-commission wipe is held like a passing one; the FAILED row above can now carry it
    try {
      await this.sanitizationReports.persistPending(deviceId);
    } catch (error) {
      this.logger.error(
        `Qualify: failed to persist held sanitization reports for device ${deviceId}: ${getErrorMessage(error)}`,
      );
    }
  }

  // read per call: the sweeper and the deadline writer share one env parse
  phoneHomeBudgetMs(): number {
    const seconds = Number(this.configService.get<string>('QUALIFY_PHONE_HOME_WAIT_SECONDS'));
    const budgetSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_QUALIFY_PHONE_HOME_WAIT_SECONDS;
    return budgetSeconds * 1000;
  }

  // false when the plan already has the step: a redelivery keeps the first deadline, a phone-home that won stays complete
  async setPhoneHomeRunning(deviceId: string, planId: string): Promise<boolean> {
    const budgetMs = this.phoneHomeBudgetMs();
    try {
      return await this.updateStepOnPlan(deviceId, planId, PHONE_HOME_STEP_NAME, PHONE_HOME_OPERATION, 'running', {
        result: { deadline_at_ms: Date.now() + budgetMs, budget_ms: budgetMs },
        onlyFrom: 'absent',
      });
    } catch (error) {
      this.logger.warn(
        `Failed to update ${PHONE_HOME_STEP_NAME} on plan for device ${deviceId}: ${getErrorMessage(error)}`,
      );
      // the device still waits for its phone-home even though the step could not be written
      return true;
    }
  }

  // false when the step already left running, so the caller knows the phone-home won the race
  async setPhoneHomeFailed(
    deviceId: string,
    planId: string,
    reason: string,
    result?: PhoneHomeFailure,
  ): Promise<boolean> {
    return this.updateStepOnPlan(deviceId, planId, PHONE_HOME_STEP_NAME, PHONE_HOME_OPERATION, 'failed', {
      result,
      error: reason,
      onlyFrom: 'running',
    });
  }

  private async completePhoneHomeStep(deviceId: string): Promise<boolean> {
    const planId = await this.getLastJobId(deviceId);
    if (!planId) return true;
    return this.updateStepOnPlan(deviceId, planId, PHONE_HOME_STEP_NAME, PHONE_HOME_OPERATION, 'complete', {
      onlyFrom: 'running',
    });
  }

  // Lua script avoids read-modify-write races when multiple result events land concurrently.
  private static readonly UPDATE_STEP_LUA = `
    local raw = redis.call('GET', KEYS[1])
    if not raw then return nil end
    local plan = cjson.decode(raw)
    local steps = plan.steps or {}
    local result = ARGV[5] ~= '' and cjson.decode(ARGV[5]) or nil
    local found = false
    for i, s in ipairs(steps) do
      if s.step_name == ARGV[1] then
        if ARGV[7] == 'absent' or (ARGV[7] ~= '' and s.status ~= ARGV[7]) then return 0 end
        s.status = ARGV[3]
        if ARGV[3] == 'running' then s.started_at = tonumber(ARGV[4]) end
        if ARGV[3] ~= 'running' then s.completed_at = tonumber(ARGV[4]) end
        if result then s.result = result end
        if ARGV[6] ~= '' then s.error = ARGV[6] end
        found = true
        break
      end
    end
    if not found then
      table.insert(steps, {
        step_name = ARGV[1],
        operation = ARGV[2],
        status = ARGV[3],
        started_at = tonumber(ARGV[4]),
        completed_at = ARGV[3] ~= 'running' and tonumber(ARGV[4]) or cjson.null,
        error = ARGV[6] ~= '' and ARGV[6] or cjson.null,
        result = result or cjson.null
      })
    end
    plan.steps = steps
    redis.call('SET', KEYS[1], cjson.encode(plan))
    return 1
  `;

  // resolves false only when onlyFrom is set and another writer wrote the step first
  private async updateStepOnPlan(
    deviceId: string,
    planId: string,
    stepName: string,
    operation: string,
    status: 'running' | 'complete' | 'failed',
    detail: { result?: PhoneHomeDeadline | PhoneHomeFailure; error?: string; onlyFrom?: 'running' | 'absent' } = {},
  ): Promise<boolean> {
    const zoneId = await this.getZoneIdForDevice(deviceId);
    if (!zoneId) return true;

    const key = REDIS_KEYS.sagaPlanById(zoneId, planId);
    const now = String(Date.now() / 1000);

    const evalCmd = this.redis.eval.bind(this.redis);
    const applied = await evalCmd(
      QualifyOrchestrationService.UPDATE_STEP_LUA,
      1,
      key,
      stepName,
      operation,
      status,
      now,
      detail.result ? JSON.stringify(detail.result) : '',
      detail.error ?? '',
      detail.onlyFrom ?? '',
    );
    if (applied === 0) {
      const outcome = detail.onlyFrom === 'absent' ? 'already exists' : `already left ${detail.onlyFrom}`;
      this.logger.log(`Qualify: ${stepName} ${outcome} for device ${deviceId} (plan=${planId})`);
      return false;
    }

    this.logger.log(`Qualify: ${stepName} set to ${status} for device ${deviceId} (plan=${planId})`);
    return true;
  }

  private async endQualifyDeployment(deviceId: string): Promise<void> {
    const attempts = 2;
    let lastError: unknown = null;
    for (let i = 0; i < attempts; i++) {
      try {
        await this.prisma.deployment.updateMany({
          where: { server: { deviceId }, endDate: null, reservationId: null },
          data: { endDate: new Date(), rescueLayerId: null },
        });
        return;
      } catch (error) {
        lastError = error;
        if (i < attempts - 1) await sleep(250);
      }
    }
    this.logger.warn(
      `Qualify: failed to end transient deployment for device ${deviceId} after ${attempts} attempts: ${getErrorMessage(lastError)}`,
    );
    throw lastError;
  }

  private async getLastJobId(deviceId: string): Promise<string | null> {
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { lastJobId: true },
    });
    return device?.lastJobId ?? null;
  }

  private async getZoneIdForDevice(deviceId: string): Promise<string | null> {
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { zoneId: true },
    });
    return device?.zoneId ?? null;
  }

  private async readCommissionBootOptions(deviceId: string): Promise<ReturnType<typeof commissionBootOptions>> {
    const job = await this.prisma.job.findUnique({
      where: { id: deviceId, jobType: JobType.Commission },
      select: { job: true },
    });
    return commissionBootOptions(job?.job);
  }
}
