import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';

import { AgentTokenService } from '../../auth/agent-token.service';
import { AuthModule } from '../../auth/auth.module';
import { ContextLogger } from '../../logger/logger.service';
import { AgentRevokeModule } from '../agent-revoke.module';
import { AgentRevokeStep } from '../agent-revoke.step';

const CACHE = Symbol('cache');

describe('AgentRevokeModule', () => {
  it('the step holds the AgentTokenService instance of the imported auth module', async () => {
    const authModule = AuthModule.forRoot({ cacheToken: CACHE });
    const moduleRef = await Test.createTestingModule({
      imports: [authModule, AgentRevokeModule.forRoot({ imports: [authModule] })],
    })
      .useMocker((token) => {
        if (token === CACHE) return {};
        if (token === ContextLogger) return new ContextLogger();
        return undefined;
      })
      .compile();

    const tokens = moduleRef.get(AgentTokenService, { strict: false });
    const step = moduleRef.get(AgentRevokeStep, { strict: false });

    expect(Reflect.get(step, 'tokens')).toBe(tokens);
  });
});
