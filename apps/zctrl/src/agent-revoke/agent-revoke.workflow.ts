import { type AgentRevokePayload, agentRevokePayloadSchema } from '@repo/hub-zctrl-protocol';

import { defineSaga } from '../saga-framework/define-saga';
import type { SagaContext, SagaDef } from '../saga-framework/saga.types';

export interface AgentRevokeStepLike {
  execute(ctx: SagaContext<AgentRevokePayload>): Promise<unknown>;
}

export function buildAgentRevokeSaga(step: AgentRevokeStepLike): SagaDef {
  return defineSaga({
    name: 'agent_revoke',
    payloadSchema: agentRevokePayloadSchema,
    steps: [
      {
        name: 'revoke_agent_tokens',
        operation: 'Revoke device agent tokens and end their sessions',
        execute: (ctx) => step.execute(ctx),
      },
    ],
  });
}
