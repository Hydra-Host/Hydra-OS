import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DeploymentType, JobStatus, JobType, LayerKind, RequestSource } from '@repo/database';
import { ServerSpecHelper } from '@repo/device-domain';
import { LayerRecord } from '@repo/layers';
import { getErrorMessage } from 'src/common/error-utils';
import { DeploymentsService } from 'src/deployments/services/deployments.service';
import { BaremetalRecord } from 'src/devices/baremetal.record';
import { hasDeprovisionInFlight } from 'src/lifecycle/deprovision-in-flight';
import { DeviceLifecycleClaim } from 'src/lifecycle/device-lifecycle-claim';
import { LifecycleService } from 'src/lifecycle/lifecycle.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { LifecyclePreparationService } from 'src/zctrl/lifecycle/lifecycle-preparation.service';
import { ZctrlProvisionService } from 'src/zctrl/lifecycle/provision.service';

// Acquires a stack host like a rental (STACK Deployment, then native provision) so the
// deployment-OS phone-home can flip the Server to PROVISIONED.
@Injectable()
export class StackProvisioningService {
  private readonly log = new Logger(StackProvisioningService.name);

  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: ConfigService,
    private readonly zctrlProvision: ZctrlProvisionService,
    private readonly deployments: DeploymentsService,
    private readonly lifecyclePrep: LifecyclePreparationService,
    private readonly lifecycle: LifecycleService,
    private readonly deviceClaim: DeviceLifecycleClaim,
  ) {}

  /** Idempotent: a Server that already has an active STACK deployment is left alone. */
  async provisionAllocatedHost(serverId: string, sshKeys: string[], organizationId: string): Promise<void> {
    const server = await this.prisma.server.findUnique({
      where: { id: serverId },
      select: { id: true, deviceId: true, storageLayouts: true },
    });
    if (!server) {
      this.log.warn(`allocated server ${serverId} not found; cannot provision`);
      return;
    }

    const existing = await this.prisma.deployment.findFirst({
      where: { server: { deviceId: server.deviceId }, endDate: null, type: DeploymentType.STACK },
      select: { id: true },
    });
    if (existing) {
      this.log.log(`server ${serverId} already has active STACK deployment ${existing.id}; skipping`);
      return;
    }

    const osSlug = this.config.get<string>('STACK_HOST_OS');
    if (!osSlug) {
      this.log.warn(`STACK_HOST_OS not set; recording allocation but NOT provisioning server ${serverId}`);
      return;
    }

    const baseLayer = await LayerRecord.findBySlug(osSlug);
    if (!baseLayer || baseLayer.kind !== LayerKind.BASE) {
      this.log.warn(`STACK_HOST_OS '${osSlug}' is not an installable base OS layer; not provisioning ${serverId}`);
      return;
    }

    const deployerId = await this.resolveDeployer(organizationId);
    if (!deployerId) {
      this.log.warn(`no member found for org ${organizationId}; cannot own a stack deployment for ${serverId}`);
      return;
    }

    // An empty layout fails the zone controller's prepare_storage, so bail before creating a deployment.
    const diskLayouts = ServerSpecHelper.defaultDiskLayouts({ server: { storageLayouts: server.storageLayouts } }).map(
      (l) => ({
        ...l,
        wipe: true,
      }),
    );
    if (!diskLayouts.length) {
      this.log.warn(
        `server ${serverId} has no resolvable disk layout (Server.storageLayouts.default/configs); not provisioning`,
      );
      return;
    }

    const { id: jobId } = await BaremetalRecord.createJob({
      deviceId: server.deviceId,
      jobType: JobType.Provision,
      job: { reason: 'stack_provision' },
      status: JobStatus.InProgress,
    });

    try {
      // The deployment must exist before dispatch: provisionDevice writes its layer rows
      // and installed_os resolves from its base layer.
      const deploymentId = await this.claimStackDeployment({
        serverId,
        deviceId: server.deviceId,
        baseLayerId: baseLayer.id,
        deployerId,
        organizationId,
      });

      // prepareForProvision sets the deployment's rescue OS, so it must run after createDeployment.
      await this.lifecyclePrep.prepareForProvision(server.deviceId, jobId);

      await this.zctrlProvision.provisionDevice(
        server.deviceId,
        jobId,
        'provisioning',
        {
          hostname: `stack-${serverId.slice(0, 8)}`,
          diskLayouts,
          pubkeys: sshKeys,
          userData: null,
          ipxeUrl: null,
          passwordHash: null,
          customizations: null,
        },
        osSlug,
        deploymentId,
      );
      this.log.log(
        `provision enqueued for stack host ${serverId} (device ${server.deviceId}, os ${osSlug}, ` +
          `deployment ${deploymentId}, job ${jobId})`,
      );
    } catch (error) {
      this.log.error(`provision failed for ${serverId}: ${getErrorMessage(error)}`);
      await BaremetalRecord.settleDispatchedJob(jobId, JobStatus.Failed, getErrorMessage(error)).catch(
        (settleError: unknown) =>
          this.log.warn(`failed to settle job ${jobId} after a failed provision: ${getErrorMessage(settleError)}`),
      );
    }
  }

  private async claimStackDeployment(host: {
    serverId: string;
    deviceId: string;
    baseLayerId: string;
    deployerId: string;
    organizationId: string;
  }): Promise<string> {
    const { serverId, deviceId, baseLayerId, deployerId, organizationId } = host;
    return this.deviceClaim.runExclusive(deviceId, async () => {
      if (await hasDeprovisionInFlight(deviceId)) {
        throw new ConflictException(`Device ${deviceId} has a deprovision in progress`);
      }
      const deployment = await this.deployments.createDeployment({
        nickname: `stack-${serverId.slice(0, 8)}`,
        customIpxeScript: false,
        sshKeyIds: [],
        deviceId,
        baseLayerId,
        deployerId,
        customerId: organizationId,
        type: DeploymentType.STACK,
        diskEncryptionEnabled: false,
      });
      return deployment.id;
    });
  }

  /** Best-effort per host: one failed deprovision doesn't block the rest. */
  async releaseStackHosts(stackId: string, organizationId: string): Promise<void> {
    const deployerId = await this.resolveDeployer(organizationId);
    if (!deployerId) return;
    const provs = await this.prisma.stackProvisioning.findMany({
      where: { stackId },
      select: { serverId: true },
    });
    for (const p of provs) {
      if (!p.serverId) continue;
      const server = await this.prisma.server.findUnique({ where: { id: p.serverId }, select: { deviceId: true } });
      if (!server) continue;
      const dep = await this.prisma.deployment.findFirst({
        where: { server: { deviceId: server.deviceId }, endDate: null, type: DeploymentType.STACK },
        select: { id: true },
      });
      if (!dep) continue;
      try {
        await this.lifecycle.requestDeprovision({
          deviceId: server.deviceId,
          userId: deployerId,
          organizationId,
          source: RequestSource.API,
        });
        this.log.log(`released stack host ${p.serverId} (device ${server.deviceId}) from stack ${stackId}`);
      } catch (error) {
        this.log.error(`releasing stack host ${p.serverId} failed: ${getErrorMessage(error)}`);
      }
    }
  }

  /** The org's owner (earliest member) — the User a stack deployment is owned by. */
  private async resolveDeployer(organizationId: string): Promise<string | null> {
    const member = await this.prisma.member.findFirst({
      where: { organizationId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      select: { userId: true },
    });
    return member?.userId ?? null;
  }
}
