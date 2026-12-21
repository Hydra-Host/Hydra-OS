import { vi } from 'vitest';

import { SagaBootGuard, type ResultTrustMode, type SessionBoot, type SessionBootReader } from '../saga-boot';

export const PLAN_SESSION: SessionBoot = { bootId: 'boot-1', planId: 'plan-1', connectedAt: 100 };

export function makeBootReader(session: SessionBoot | null = PLAN_SESSION, live?: SessionBoot[]) {
  return {
    read: vi.fn<SessionBootReader['read']>(() => session),
    readAll: vi.fn<SessionBootReader['readAll']>(async () => live ?? (session === null ? [] : [session])),
  };
}

export function makeBootGuard(reader: SessionBootReader = makeBootReader(), mode: ResultTrustMode = 'observe') {
  const logger = { warning: vi.fn(async (_message: string) => undefined) };
  return { guard: new SagaBootGuard(reader, mode, logger), logger };
}
