import { Controller } from '@nestjs/common';
import { contract } from '@repo/api-client';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';
import { ZctrlEgressService } from './zctrl-egress.service';
import { ZctrlsService } from './zctrls.service';

@Controller()
export class ZctrlsController {
  constructor(
    private readonly zctrlsService: ZctrlsService,
    private readonly zctrlEgressService: ZctrlEgressService,
  ) {}

  @TsRestHandler(contract.getZctrlEgress)
  async getZctrlEgress() {
    return tsRestHandler(contract.getZctrlEgress, async () => {
      const body = await this.zctrlEgressService.getEgressNetworks();
      return { status: 200, body };
    });
  }

  // Canonical pair. Same service calls as the retired /bridges handlers below, so both answer
  // one body from one organization-scoped query.
  @TsRestHandler(contract.getZctrls)
  async getZctrls() {
    return tsRestHandler(contract.getZctrls, async ({ query }) => {
      const result = await this.zctrlsService.getZctrlsPaginated(query);
      return { status: 200, body: result };
    });
  }

  @TsRestHandler(contract.getZctrlById)
  async getZctrlById() {
    return tsRestHandler(contract.getZctrlById, async ({ params }) => {
      const zctrl = await this.zctrlsService.getZctrlById(params.zctrlId);
      return { status: 200, body: zctrl };
    });
  }

  @TsRestHandler(contract.updateZctrl)
  async updateZctrl() {
    return tsRestHandler(contract.updateZctrl, async ({ params, body }) => {
      const zctrl = await this.zctrlsService.updateZctrl(params.zctrlId, body);
      return { status: 200, body: zctrl };
    });
  }

  /** @deprecated Use the `getZctrls` handler. Retired path, kept for one release. */
  @TsRestHandler(contract.getBridges)
  async getBridges() {
    return tsRestHandler(contract.getBridges, async ({ query }) => {
      const result = await this.zctrlsService.getZctrlsPaginated(query);
      return { status: 200, body: result };
    });
  }

  /** @deprecated Use the `getZctrlById` handler. Retired path, kept for one release. */
  @TsRestHandler(contract.getBridgeById)
  async getBridgeById() {
    return tsRestHandler(contract.getBridgeById, async ({ params }) => {
      const zctrl = await this.zctrlsService.getZctrlById(params.bridgeId);
      return { status: 200, body: zctrl };
    });
  }
}
