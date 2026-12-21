import {
  DeviceSecretActorType,
  DeviceSecretAuditEventType,
  DeviceSecretKind,
  DeviceSecretPurpose,
} from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceSecretAuditService } from '../device-secret-audit.service';

function makeService() {
  const create = vi.fn().mockResolvedValue({ id: 'evt' });
  const findFirst = vi.fn().mockResolvedValue(null);
  const prisma = { deviceSecretAuditEvent: { create, findFirst } };
  const logger = { error: vi.fn(), warn: vi.fn(), log: vi.fn() };
  const contextService = {
    requestFields: () => ({ method: null, path: null, ipAddress: '203.0.113.7', userAgent: 'curl/8' }),
  };
  const service = new DeviceSecretAuditService(prisma as never, logger as never, contextService as never);
  return { service, create, findFirst, logger };
}

const BASE = {
  deviceId: 'dev-1',
  event: DeviceSecretAuditEventType.WRITE,
  purpose: DeviceSecretPurpose.BMC,
  actor: { type: DeviceSecretActorType.USER, id: 'user-1' },
} as const;

describe('DeviceSecretAuditService', () => {
  beforeEach(() => vi.clearAllMocks());

  it('persists an event with actor, device, and metadata mapped onto the row', async () => {
    const { service, create } = makeService();
    await service.record({
      ...BASE,
      kind: DeviceSecretKind.USER,
      version: 3,
      requestId: 'req-9',
      payload: { zoneId: 'zone-1', keyGen: 2 },
    });
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0][0]).toEqual({
      data: {
        deviceId: 'dev-1',
        event: DeviceSecretAuditEventType.WRITE,
        purpose: DeviceSecretPurpose.BMC,
        zoneSecretPurpose: null,
        kind: DeviceSecretKind.USER,
        version: 3,
        actorType: DeviceSecretActorType.USER,
        actor: 'user-1',
        requestId: 'req-9',
        ip: '203.0.113.7',
        userAgent: 'curl/8',
        grantId: null,
        payload: { zoneId: 'zone-1', keyGen: 2 },
      },
    });
  });

  it('defaults optional fields to null and omits payload when absent', async () => {
    const { service, create } = makeService();
    await service.record({ ...BASE, actor: { type: DeviceSecretActorType.SYSTEM, id: null } });
    const data = create.mock.calls[0][0].data;
    expect(data.kind).toBeNull();
    expect(data.version).toBeNull();
    expect(data.requestId).toBeNull();
    expect(data.actorType).toBe(DeviceSecretActorType.SYSTEM);
    expect(data.actor).toBeNull();
    expect('payload' in data).toBe(false);
  });

  it('is fail-soft on the shared client: a write failure is logged, never thrown', async () => {
    const { service, create, logger } = makeService();
    create.mockRejectedValueOnce(new Error('db down'));
    await expect(service.record(BASE)).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledOnce();
    expect(logger.error.mock.calls[0][0]).toContain('db down');
  });

  it('is fail-soft for a SYSTEM DISPATCH row whose insert is rejected', async () => {
    const { service, create, logger } = makeService();
    create.mockRejectedValueOnce(new Error('db down'));
    await expect(
      service.record({
        ...BASE,
        event: DeviceSecretAuditEventType.DISPATCH,
        actor: { type: DeviceSecretActorType.SYSTEM, id: null },
      }),
    ).resolves.toBeUndefined();
    expect(logger.error.mock.calls[0][0]).toContain('DISPATCH');
  });

  it('propagates failures when given a transaction client (audit must be atomic)', async () => {
    const { service, logger } = makeService();
    const txCreate = vi.fn().mockRejectedValue(new Error('tx rollback'));
    const tx = { deviceSecretAuditEvent: { create: txCreate } };
    await expect(service.record(BASE, tx as never)).rejects.toThrow('tx rollback');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('records ip/userAgent from the actor when present', async () => {
    const { service, create } = makeService();
    await service.record({
      ...BASE,
      actor: { type: DeviceSecretActorType.USER, id: 'u', ip: '10.0.0.1', userAgent: 'curl' },
    });
    const data = create.mock.calls[0][0].data;
    expect(data.ip).toBe('10.0.0.1');
    expect(data.userAgent).toBe('curl');
  });

  it('records a device-less DISPATCH against the zone (zoneId set, no device connect)', async () => {
    const { service, create } = makeService();
    await service.record({
      deviceId: null,
      zoneId: 'zone-1',
      event: DeviceSecretAuditEventType.DISPATCH,
      purpose: DeviceSecretPurpose.BMC,
      actor: { type: DeviceSecretActorType.USER, id: 'user-1' },
    });
    const data = create.mock.calls[0][0].data;
    expect(data.zoneId).toBe('zone-1');
    expect('device' in data).toBe(false);
  });

  it('throws when neither deviceId nor zoneId is provided (scope invariant)', async () => {
    const { service, create } = makeService();
    await expect(
      service.record({
        deviceId: null,
        zoneId: null,
        event: DeviceSecretAuditEventType.DISPATCH,
        actor: { type: DeviceSecretActorType.SYSTEM, id: null },
      }),
    ).rejects.toThrow('requires a deviceId or zoneId scope');
    expect(create).not.toHaveBeenCalled();
  });

  it('fills ip and userAgent from the request for a USER actor that carries none', async () => {
    const { service, create } = makeService();
    await service.record(BASE);
    const data = create.mock.calls[0][0].data;
    expect(data.ip).toBe('203.0.113.7');
    expect(data.userAgent).toBe('curl/8');
  });

  it('keeps the actor ip when the actor carries one', async () => {
    const { service, create } = makeService();
    await service.record({ ...BASE, actor: { type: DeviceSecretActorType.USER, id: 'u', ip: '198.51.100.9' } });
    expect(create.mock.calls[0][0].data.ip).toBe('198.51.100.9');
  });

  it('leaves ip null for a SYSTEM actor', async () => {
    const { service, create } = makeService();
    await service.record({ ...BASE, actor: { type: DeviceSecretActorType.SYSTEM, id: null } });
    const data = create.mock.calls[0][0].data;
    expect(data.ip).toBeNull();
    expect(data.userAgent).toBeNull();
  });

  it('stores onBehalfOf and grantId', async () => {
    const { service, create } = makeService();
    const onBehalfOf = { userId: 'svc-1', apiKeyId: 'key-1', ip: '10.0.0.5', verified: true };
    await service.record({ ...BASE, actor: { type: DeviceSecretActorType.USER, id: 'u', onBehalfOf }, grantId: 'g-1' });
    const data = create.mock.calls[0][0].data;
    expect(data.onBehalfOf).toEqual(onBehalfOf);
    expect(data.grantId).toBe('g-1');
  });

  it.each([
    ['a device', { deviceId: 'dev-1' }],
    ['a zone', { zoneId: 'zone-1' }],
  ])('looks for a user terminal reveal row scoped to %s', async (_label, scope) => {
    const { service, findFirst } = makeService();
    findFirst.mockResolvedValueOnce({ id: 'terminal' });

    expect(await service.hasUserTerminalReveal(scope, 'req-1')).toBe(true);
    expect(await service.hasUserTerminalReveal(scope, 'req-1')).toBe(false);
    expect(findFirst.mock.calls[0][0]).toEqual({
      where: {
        ...scope,
        requestId: 'req-1',
        actorType: DeviceSecretActorType.USER,
        event: { in: [DeviceSecretAuditEventType.REVEAL_DELIVERED, DeviceSecretAuditEventType.REVEAL_FAILED] },
      },
      select: { id: true },
    });
  });
});
