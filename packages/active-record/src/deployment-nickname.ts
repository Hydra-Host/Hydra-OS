import { ConflictException } from '@nestjs/common';
import { DEPLOYMENT_ACTIVE_NICKNAME_INDEX, isUniqueViolationOf } from '@repo/database';

export const DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE =
  'An active deployment with this name already exists in your organization';

// The active-nickname index is the race-safe guarantee behind every name check, so only its violation becomes a 409;
// any other unique violation (server, SSH keys) or failure propagates.
export async function conflictOnNicknameViolation<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (isUniqueViolationOf(error, DEPLOYMENT_ACTIVE_NICKNAME_INDEX)) {
      throw new ConflictException(DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE);
    }
    throw error;
  }
}
