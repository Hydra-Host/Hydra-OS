import { describe, expect, it, vi } from 'vitest';
import { DEPLOYMENT_ACTIVE_NICKNAME_INDEX, isDeploymentNicknameTaken, isUniqueViolationOf, Prisma } from '../index.js';

const p2002 = (meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test', meta });

const driverMessage = (originalMessage: unknown) => ({ driverAdapterError: { cause: { originalMessage } } });

describe('isUniqueViolationOf', () => {
  const index = DEPLOYMENT_ACTIVE_NICKNAME_INDEX;

  it('matches a meta.target equal to the index name', () => {
    expect(isUniqueViolationOf(p2002({ target: index }), index)).toBe(true);
  });

  it('matches the index named in the driver message when meta.target is another name', () => {
    const message = `duplicate key value violates unique constraint "${index}"`;
    expect(isUniqueViolationOf(p2002({ target: 'other', ...driverMessage(message) }), index)).toBe(true);
  });

  it('rejects a driver message that names another index, even one that contains this name', () => {
    expect(
      isUniqueViolationOf(p2002(driverMessage('violates unique constraint "Deployment_active_server_unique"')), index),
    ).toBe(false);
    expect(isUniqueViolationOf(p2002(driverMessage(`violates unique constraint "${index}_other"`)), index)).toBe(false);
  });

  it('rejects a P2002 whose meta is missing or not a record', () => {
    expect(isUniqueViolationOf(p2002(), index)).toBe(false);
    const nonRecord = new Prisma.PrismaClientKnownRequestError('x', { code: 'P2002', clientVersion: 'test' });
    Object.assign(nonRecord, { meta: 'text' });
    expect(isUniqueViolationOf(nonRecord, index)).toBe(false);
  });

  it('rejects a P2002 without a driver adapter error or its cause', () => {
    expect(isUniqueViolationOf(p2002({ driverAdapterError: 'boom' }), index)).toBe(false);
    expect(isUniqueViolationOf(p2002({ driverAdapterError: {} }), index)).toBe(false);
    expect(isUniqueViolationOf(p2002({ driverAdapterError: { cause: 'boom' } }), index)).toBe(false);
  });

  it('rejects a driver message that is not a string', () => {
    expect(isUniqueViolationOf(p2002(driverMessage(42)), index)).toBe(false);
    expect(isUniqueViolationOf(p2002(driverMessage(undefined)), index)).toBe(false);
  });

  it('rejects other Prisma codes and non-Prisma errors', () => {
    const notFound = new Prisma.PrismaClientKnownRequestError('x', {
      code: 'P2025',
      clientVersion: 'test',
      meta: { target: index },
    });
    expect(isUniqueViolationOf(notFound, index)).toBe(false);
    expect(isUniqueViolationOf(new Error(`"${index}"`), index)).toBe(false);
    expect(isUniqueViolationOf(null, index)).toBe(false);
  });
});

describe('isDeploymentNicknameTaken', () => {
  const clientAnswering = (taken: boolean) => {
    const spy = vi.fn().mockResolvedValue([{ taken }]);
    return { client: { $queryRaw: spy } as unknown as Parameters<typeof isDeploymentNicknameTaken>[0], spy };
  };
  const queryOf = (spy: ReturnType<typeof vi.fn>) => spy.mock.calls[0]?.[0] as Prisma.Sql;

  it('skips a blank or whitespace name without reading', async () => {
    const { client, spy } = clientAnswering(true);
    expect(await isDeploymentNicknameTaken(client, { customerId: 'org', nickname: '' })).toBe(false);
    expect(await isDeploymentNicknameTaken(client, { customerId: 'org', nickname: '   ' })).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('compares the trimmed name with the index expression among the org\u2019s active deployments', async () => {
    const { client, spy } = clientAnswering(true);
    expect(await isDeploymentNicknameTaken(client, { customerId: 'org', nickname: '  Box_% ' })).toBe(true);
    const query = queryOf(spy);
    expect(query.text).toContain('"endDate" IS NULL AND lower(nickname) = lower($2)');
    expect(query.text).not.toMatch(/ILIKE|LIKE/i);
    expect(query.values).toEqual(['org', 'Box_%']);
  });

  it('excludes the deployment being renamed', async () => {
    const { client, spy } = clientAnswering(false);
    expect(
      await isDeploymentNicknameTaken(client, { customerId: 'org', nickname: 'box', exceptDeploymentId: 'dep-1' }),
    ).toBe(false);
    const query = queryOf(spy);
    expect(query.text).toContain('AND id <> $3');
    expect(query.values).toEqual(['org', 'box', 'dep-1']);
  });

  it('answers false when the query returns no row', async () => {
    const spy = vi.fn().mockResolvedValue([]);
    const client = { $queryRaw: spy } as unknown as Parameters<typeof isDeploymentNicknameTaken>[0];
    expect(await isDeploymentNicknameTaken(client, { customerId: 'org', nickname: 'box' })).toBe(false);
  });
});
