import type { AgentRevokePayload } from '@repo/hub-zctrl-protocol';

import type { AgentTokenService } from '../auth/agent-token.service';
import type { SagaContext } from '../saga-framework/saga.types';

export class AgentRevokeStep {
  constructor(private readonly tokens: Pick<AgentTokenService, 'revokeDevice' | 'revokeAllDevices'>) {}

  async execute(ctx: SagaContext<AgentRevokePayload>): Promise<Record<string, unknown>> {
    const { payload, jobId } = ctx;
    const result =
      payload.scope === 'device'
        ? await this.tokens.revokeDevice(payload.device_id, jobId)
        : await this.tokens.revokeAllDevices(jobId);
    return {
      scope: payload.scope,
      revoked_tokens: result.revokedTokens,
      cancelled_sessions: result.cancelledSessions,
    };
  }
}
