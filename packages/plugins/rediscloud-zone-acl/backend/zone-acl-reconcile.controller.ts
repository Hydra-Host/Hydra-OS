import { PluginOperatorGuard } from '@hydrahost/plugin-sdk/nest';
import { Controller, Inject, UseGuards } from '@nestjs/common';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';

import { contractFragment } from '../contract';
import { ZoneAclOperatorService } from './zone-acl-operator.service';

@UseGuards(PluginOperatorGuard)
@Controller()
export class ZoneAclReconcileController {
  constructor(@Inject(ZoneAclOperatorService) private readonly operator: ZoneAclOperatorService) {}

  @TsRestHandler(contractFragment.rediscloudZoneAclReconcile)
  reconcile() {
    return tsRestHandler(contractFragment.rediscloudZoneAclReconcile, async () => ({
      status: 200,
      body: await this.operator.reconcile(),
    }));
  }

  @TsRestHandler(contractFragment.rediscloudZoneAclCredential)
  credential() {
    return tsRestHandler(contractFragment.rediscloudZoneAclCredential, async ({ params }) => ({
      status: 200,
      body: await this.operator.revealCredential(params.zoneId),
    }));
  }

  @TsRestHandler(contractFragment.rediscloudZoneAclStatus)
  status() {
    return tsRestHandler(contractFragment.rediscloudZoneAclStatus, async () => ({
      status: 200,
      body: await this.operator.status(),
    }));
  }

  @TsRestHandler(contractFragment.rediscloudZoneAclZones)
  zones() {
    return tsRestHandler(contractFragment.rediscloudZoneAclZones, async () => ({
      status: 200,
      body: await this.operator.listZones(),
    }));
  }

  @TsRestHandler(contractFragment.rediscloudZoneAclProvision)
  provision() {
    return tsRestHandler(contractFragment.rediscloudZoneAclProvision, async ({ params }) => ({
      status: 202,
      body: await this.operator.provisionZone(params.zoneId),
    }));
  }

  @TsRestHandler(contractFragment.rediscloudZoneAclCancel)
  cancel() {
    return tsRestHandler(contractFragment.rediscloudZoneAclCancel, async () => ({
      status: 202,
      body: await this.operator.cancel(),
    }));
  }
}
