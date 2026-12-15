import { PLUGIN_REQUEST_CONTEXT, type PluginRequestContext } from '@hydrahost/plugin-sdk';
import { PLUGIN_OPERATOR_ADMIN_ORG, PluginOperatorGuard } from '@hydrahost/plugin-sdk/nest';
import { Controller, Inject, UseGuards } from '@nestjs/common';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';

import { contractFragment } from '../contract';
import { NetrisMappingService } from './netris-mapping.service';

type NetrisAction = 'read' | 'manage-mappings';

@UseGuards(PluginOperatorGuard)
@Controller()
export class NetrisMappingController {
  constructor(
    private readonly mappings: NetrisMappingService,
    @Inject(PLUGIN_REQUEST_CONTEXT) private readonly ctx: PluginRequestContext,
    @Inject(PLUGIN_OPERATOR_ADMIN_ORG) private readonly adminOrganizationId: string,
  ) {}

  private authorize(action: NetrisAction): void {
    this.ctx.requirePermission('netris', action);
    this.ctx.requireOperator({ adminOrganizationId: this.adminOrganizationId });
  }

  @TsRestHandler(contractFragment.netrisListZoneMappings)
  listZoneMappings() {
    return tsRestHandler(contractFragment.netrisListZoneMappings, async () => {
      this.authorize('read');
      return { status: 200, body: await this.mappings.listZoneMappings() };
    });
  }

  @TsRestHandler(contractFragment.netrisSetZoneSite)
  setZoneSite() {
    return tsRestHandler(contractFragment.netrisSetZoneSite, async ({ params, body }) => {
      this.authorize('manage-mappings');
      return { status: 200, body: await this.mappings.setZoneSite(params.zoneId, body.netrisSiteId) };
    });
  }

  @TsRestHandler(contractFragment.netrisDeleteZoneSite)
  deleteZoneSite() {
    return tsRestHandler(contractFragment.netrisDeleteZoneSite, async ({ params }) => {
      this.authorize('manage-mappings');
      await this.mappings.deleteZoneSite(params.zoneId);
      return { status: 204, body: undefined };
    });
  }

  @TsRestHandler(contractFragment.netrisSetZoneServerClusterTemplate)
  setZoneServerClusterTemplate() {
    return tsRestHandler(contractFragment.netrisSetZoneServerClusterTemplate, async ({ params, body }) => {
      this.authorize('manage-mappings');
      return {
        status: 200,
        body: await this.mappings.setZoneServerClusterTemplate(
          params.zoneId,
          params.networkType,
          body.netrisTemplateId,
        ),
      };
    });
  }

  @TsRestHandler(contractFragment.netrisDeleteZoneServerClusterTemplate)
  deleteZoneServerClusterTemplate() {
    return tsRestHandler(contractFragment.netrisDeleteZoneServerClusterTemplate, async ({ params }) => {
      this.authorize('manage-mappings');
      await this.mappings.deleteZoneServerClusterTemplate(params.zoneId, params.networkType);
      return { status: 204, body: undefined };
    });
  }
}
