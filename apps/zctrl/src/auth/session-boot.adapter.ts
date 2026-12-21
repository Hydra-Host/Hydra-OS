import type { SessionBootPort } from '@repo/agent-channel-server';
import { isBootIntentLive, type BootIntent } from '@repo/hub-zctrl-protocol';

import type { AgentAuthConfig } from './agent-auth.config';
import type { AgentTokenService } from './agent-token.service';

export type ReadBootIntent = (deviceId: string) => Promise<BootIntent | null>;

export function buildSessionBootPort(
  tokens: Pick<AgentTokenService, 'currentBoot'>,
  config: Pick<AgentAuthConfig, 'sessionIntegrityMode' | 'allowUnboundSessions'>,
  readBootIntent?: ReadBootIntent,
  now: () => Date = () => new Date(),
): SessionBootPort {
  return {
    mode: config.sessionIntegrityMode,
    allowUnboundSessions: config.allowUnboundSessions,
    async expectedBoot(deviceId) {
      const current = await tokens.currentBoot(deviceId);
      if (current === null) return null;
      if (current.revoked || readBootIntent === undefined) {
        return { bootId: current.bootId, intentPlanId: null, revoked: current.revoked };
      }
      const intent = await readBootIntent(deviceId);
      const live = intent !== null && isBootIntentLive(intent, now().getTime());
      return { bootId: current.bootId, intentPlanId: live ? intent.plan_id : null, revoked: current.revoked };
    },
  };
}
