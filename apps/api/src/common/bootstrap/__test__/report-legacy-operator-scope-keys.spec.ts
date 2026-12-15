// proves the boot line for the keys of the staff organization that have no stored operator-scope grant
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PrismaClient } from '../../../prisma/prisma.client';
import { NoStaffPolicy, STAFF_POLICY, type StaffPolicy } from '../../authz/staff-policy';
import { reportLegacyOperatorScopeKeys } from '../report-legacy-operator-scope-keys';

const STAFF_ORG_ID = 'org-staff';
const staffPolicy: StaffPolicy = { staffOrganizationId: () => STAFF_ORG_ID, isStaff: () => false };

function makeApp(policy: StaffPolicy, keys: { id: string }[] | Error = []) {
  const findMany = keys instanceof Error ? vi.fn().mockRejectedValue(keys) : vi.fn().mockResolvedValue(keys);
  const get = vi.fn((token: unknown) => {
    if (token === STAFF_POLICY) return policy;
    if (token === PrismaClient) return { apiKey: { findMany } };
    throw new Error(`Unexpected token ${String(token)}`);
  });
  return { app: { get } as never, findMany };
}

describe('reportLegacyOperatorScopeKeys', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes one warning with the count and the ids of the keys of the staff organization', async () => {
    const { app, findMany } = makeApp(staffPolicy, [{ id: 'key-a' }, { id: 'key-b' }]);

    await reportLegacyOperatorScopeKeys(app);

    expect(findMany).toHaveBeenCalledWith({
      where: { organizationId: STAFF_ORG_ID, operatorScopeGranted: null, enabled: true },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^2 enabled API key\(s\) .*org-staff.*: key-a, key-b$/));
    expect(log).not.toHaveBeenCalled();
  });

  it('writes one line and no warning when each key has a stored grant', async () => {
    const { app } = makeApp(staffPolicy);

    await reportLegacyOperatorScopeKeys(app);

    expect(warn).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no staff policy', new NoStaffPolicy()],
    ['an empty staff organization id', { staffOrganizationId: () => '', isStaff: () => false }],
  ])('reads no key and writes no line with %s', async (_, policy) => {
    const { app, findMany } = makeApp(policy);

    await reportLegacyOperatorScopeKeys(app);

    expect(findMany).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('writes one warning and resolves when the read fails', async () => {
    const { app } = makeApp(staffPolicy, new Error('connection refused'));

    await expect(reportLegacyOperatorScopeKeys(app)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection refused'));
  });
});
