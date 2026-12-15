import { INestApplicationContext, Logger } from '@nestjs/common';

import { PrismaClient } from '../../prisma/prisma.client';
import { STAFF_POLICY, type StaffPolicy } from '../authz/staff-policy';
import { getErrorMessage } from '../error-utils';

/** One line for the keys of the staff organization that keep operator scope with no stored grant. Ids only. */
export async function reportLegacyOperatorScopeKeys(app: INestApplicationContext): Promise<void> {
  const logger = new Logger('OperatorScopeKeys');
  try {
    const staffOrganizationId = app.get<StaffPolicy>(STAFF_POLICY, { strict: false }).staffOrganizationId();
    if (!staffOrganizationId) return;
    const keys = await app.get(PrismaClient, { strict: false }).apiKey.findMany({
      where: { organizationId: staffOrganizationId, operatorScopeGranted: null, enabled: true },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    if (keys.length === 0) {
      logger.log(
        `Each enabled API key of the staff organization ${staffOrganizationId} has a stored operator-scope grant.`,
      );
      return;
    }
    const ids = keys.map(({ id }) => id).join(', ');
    logger.warn(
      `${keys.length} enabled API key(s) of the staff organization ${staffOrganizationId} have no stored operator-scope grant and keep operator scope. Change the scope of each key from a staff session, or replace it: ${ids}`,
    );
  } catch (error) {
    logger.warn(`Could not list the API keys with no stored operator-scope grant: ${getErrorMessage(error)}`);
  }
}
