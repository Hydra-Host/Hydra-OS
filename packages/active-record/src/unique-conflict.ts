import { ConflictException } from '@nestjs/common';
import { isUniqueViolation } from '@repo/database';

// Pre-write uniqueness reads are a fast path; the unique index is the race-safe guarantee this maps to 409.
export async function conflictOnUniqueViolation<T>(write: () => Promise<T>, message: string): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictException(message);
    throw error;
  }
}
