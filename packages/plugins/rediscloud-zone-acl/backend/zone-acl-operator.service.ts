import { PLUGIN_REQUEST_CONTEXT, type PluginRequestContext } from '@hydrahost/plugin-sdk';
import { logPluginMutation, PLUGIN_OPERATOR_ADMIN_ORG } from '@hydrahost/plugin-sdk/nest';
import { Inject, Injectable, Logger } from '@nestjs/common';

import { REDISCLOUD_ACTIONS, REDISCLOUD_RESOURCE } from '../permissions';
import type { Message, ReconcileResult, RunStarted, Status, ZoneAclCredential, ZoneList } from '../schemas';
import { ZoneAclProvisionerService } from './zone-acl-provisioner.service';
import { ZoneAclReconciler } from './zone-acl-reconciler.service';
import { ZoneAclRunService } from './zone-acl-run.service';

type RedisCloudAction = (typeof REDISCLOUD_ACTIONS)[keyof typeof REDISCLOUD_ACTIONS];

/** The gate of every route. The services it calls also run from the cron and zone events, with no caller to gate. */
@Injectable()
export class ZoneAclOperatorService {
  private readonly logger = new Logger(ZoneAclOperatorService.name);

  constructor(
    @Inject(ZoneAclReconciler) private readonly reconciler: ZoneAclReconciler,
    @Inject(ZoneAclProvisionerService) private readonly provisioner: ZoneAclProvisionerService,
    @Inject(ZoneAclRunService) private readonly runService: ZoneAclRunService,
    @Inject(PLUGIN_REQUEST_CONTEXT) private readonly ctx: PluginRequestContext,
    @Inject(PLUGIN_OPERATOR_ADMIN_ORG) private readonly adminOrganizationId: string,
  ) {}

  status(): Promise<Status> {
    this.authorize(REDISCLOUD_ACTIONS.status);
    return this.runService.status();
  }

  listZones(): Promise<ZoneList> {
    this.authorize(REDISCLOUD_ACTIONS.listZones);
    return this.runService.listZones();
  }

  async reconcile(): Promise<ReconcileResult> {
    this.authorize(REDISCLOUD_ACTIONS.reconcile);
    const result = await this.reconciler.reconcile();
    logPluginMutation(
      this.logger,
      this.ctx,
      `RedisCloud reconcile of every zone ran in ${result.mode} mode (${result.createdZoneIds.length} created, ${result.adoptedZoneIds.length} adopted, ${result.deactivatedZoneIds.length} deactivated, ${result.ruleUpdatedZoneIds.length} rules updated, ${result.errors.length} errors)`,
    );
    return result;
  }

  provisionZone(zoneId: string): Promise<RunStarted> {
    this.authorize(REDISCLOUD_ACTIONS.provision);
    return this.runService.startZone(zoneId);
  }

  cancel(): Promise<Message> {
    this.authorize(REDISCLOUD_ACTIONS.cancel);
    return this.runService.cancel();
  }

  // Instance operator only: the admin organization never reads a plaintext ACL password.
  revealCredential(zoneId: string): Promise<ZoneAclCredential> {
    this.ctx.requirePermission(REDISCLOUD_RESOURCE, REDISCLOUD_ACTIONS.revealCredential);
    this.ctx.requireInstanceOperator();
    return this.provisioner.fetchCredential(zoneId);
  }

  private authorize(action: RedisCloudAction): void {
    this.ctx.requirePermission(REDISCLOUD_RESOURCE, action);
    this.ctx.requireOperator({ adminOrganizationId: this.adminOrganizationId });
  }
}
