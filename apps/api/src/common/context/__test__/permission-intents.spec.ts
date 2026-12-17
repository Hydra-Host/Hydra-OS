import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { describe, expect, it, vi } from 'vitest';
import { ContextService, type PermissionIntent } from '../context.service';
import { selectIntents } from '../permission-intents';

vi.mock('@hydrahost/plugins-config', async (importOriginal) => {
  const { withOperatorScopeFixture } = await import('../../../../test/support/operator-scope-fixture');
  return withOperatorScopeFixture(await importOriginal<typeof import('@hydrahost/plugins-config')>());
});

const COLOCATION_UPDATE = { resource: 'colocation', action: 'update' };

function inRequest(callback: (svc: ContextService) => PermissionIntent[]): PermissionIntent[] {
  const svc = new ContextService(new DesignationOperatorPolicy());
  let intents: PermissionIntent[] = [];
  svc.run({ requestId: 'r' }, () => {
    intents = callback(svc);
  });
  return intents;
}

describe('selectIntents', () => {
  it('mints the decorated fallback when the handler only passed a read gate', () => {
    // PATCH colocation reads the zone count after the write, which records an allowed zone:read.
    const intents = inRequest((svc) => {
      svc.pushIntent('zone', 'read', false);
      return selectIntents(svc, COLOCATION_UPDATE);
    });

    expect(intents).toEqual([expect.objectContaining({ id: 'synthetic', resource: 'colocation', action: 'update' })]);
  });

  it('mints nothing when a tier 1 emit superseded the gate, even beside a read gate', () => {
    const intents = inRequest((svc) => {
      svc.pushIntent('zone', 'read', false);
      const handle = svc.pushIntent('role', 'create', false);
      svc.finalizeIntents([handle!]);
      return selectIntents(svc, COLOCATION_UPDATE);
    });

    expect(intents).toEqual([]);
  });

  it('returns the mutating gate intent instead of a fallback', () => {
    const intents = inRequest((svc) => {
      svc.pushIntent('zone', 'read', false);
      svc.pushIntent('zone', 'update', false);
      return selectIntents(svc, COLOCATION_UPDATE);
    });

    expect(intents).toEqual([expect.objectContaining({ resource: 'zone', action: 'update' })]);
  });

  it('keeps a denied read and mints no fallback beside it', () => {
    const intents = inRequest((svc) => {
      svc.pushIntent('zone', 'read', true);
      return selectIntents(svc, COLOCATION_UPDATE);
    });

    expect(intents).toEqual([expect.objectContaining({ resource: 'zone', action: 'read', denied: true })]);
  });

  it('writes nothing for an undecorated handler that only read', () => {
    const intents = inRequest((svc) => {
      svc.pushIntent('zone', 'read', false);
      return selectIntents(svc, undefined);
    });

    expect(intents).toEqual([]);
  });
});

describe('selectIntents operator-scope plugin keys', () => {
  it('keeps an allowed mutating operator-scope plugin gate so its audit row is written', () => {
    const intents = inRequest((svc) => {
      svc.pushIntent('fixture-ops', 'ban', false);
      return selectIntents(svc, undefined);
    });

    expect(intents).toEqual([expect.objectContaining({ resource: 'fixture-ops', action: 'ban', denied: false })]);
  });
});
