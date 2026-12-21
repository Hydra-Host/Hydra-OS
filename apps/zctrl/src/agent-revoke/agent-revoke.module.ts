import { type DynamicModule, Module, type OnModuleInit } from '@nestjs/common';

import { AgentTokenService } from '../auth/agent-token.service';
import { registerSagaDef } from '../saga-framework/saga-registry';

import { AgentRevokeStep } from './agent-revoke.step';
import { buildAgentRevokeSaga } from './agent-revoke.workflow';

@Module({})
export class AgentRevokeModule implements OnModuleInit {
  constructor(private readonly step: AgentRevokeStep) {}

  // imports the one auth module instance: a second AuthModule.forRoot would build a token service with no session cancel
  static forRoot(options: { imports: DynamicModule[] }): DynamicModule {
    return {
      module: AgentRevokeModule,
      imports: options.imports,
      providers: [
        {
          provide: AgentRevokeStep,
          useFactory: (tokens: AgentTokenService) => new AgentRevokeStep(tokens),
          inject: [AgentTokenService],
        },
      ],
    };
  }

  onModuleInit(): void {
    registerSagaDef(buildAgentRevokeSaga(this.step));
  }
}
