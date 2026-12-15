import { Inject, Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';

import { shareScopedModules } from '../scoped-module-imports';

const sessionCache = { marker: 'auth-session-cache' };

class StubAuthSessionCacheModule {}

const stubAuthSessionCacheModule = {
  module: StubAuthSessionCacheModule,
  providers: [{ provide: 'AUTH_SESSION_CACHE', useValue: sessionCache }],
  exports: ['AUTH_SESSION_CACHE'],
};

@Injectable()
class SessionAwareService {
  constructor(@Inject('AUTH_SESSION_CACHE') readonly cache: unknown) {}
}

@Module({ providers: [SessionAwareService], exports: [SessionAwareService] })
class UsersChildModule {}

@Module({ imports: [UsersChildModule] })
class PluginRootModule {}

describe('AUTH_SESSION_CACHE scoping', () => {
  it('is reachable from nested plugin modules after shareScopedModules', async () => {
    shareScopedModules(PluginRootModule, [stubAuthSessionCacheModule]);
    const moduleRef = await Test.createTestingModule({ imports: [PluginRootModule] }).compile();
    expect(moduleRef.get(SessionAwareService).cache).toBe(sessionCache);
  });
});