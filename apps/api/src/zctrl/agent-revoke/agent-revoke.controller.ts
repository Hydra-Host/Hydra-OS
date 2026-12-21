import { Controller } from '@nestjs/common';
import { contract } from '@repo/api-client';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';
import { AgentRevokeRequestService } from './agent-revoke-request.service';

@Controller()
export class AgentRevokeController {
  constructor(private readonly requests: AgentRevokeRequestService) {}

  @TsRestHandler(contract.revokeDeviceAgentToken)
  async revokeDeviceAgentToken() {
    return tsRestHandler(contract.revokeDeviceAgentToken, async ({ params }) => ({
      status: 202 as const,
      body: await this.requests.revokeDevice(params.deviceId),
    }));
  }

  @TsRestHandler(contract.revokeZoneAgentTokens)
  async revokeZoneAgentTokens() {
    return tsRestHandler(contract.revokeZoneAgentTokens, async ({ params }) => ({
      status: 202 as const,
      body: await this.requests.revokeZone(params.zoneId),
    }));
  }
}
