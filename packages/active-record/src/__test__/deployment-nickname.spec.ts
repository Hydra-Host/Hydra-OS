import { ConflictException } from '@nestjs/common';
import { DEPLOYMENT_ACTIVE_NICKNAME_INDEX } from '@repo/database';
import { uniqueViolationFromIndex } from '@repo/database/testing';
import { describe, expect, it } from 'vitest';
import { conflictOnNicknameViolation, DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE } from '../deployment-nickname';

describe('conflictOnNicknameViolation', () => {
  it('returns what the write produced', async () => {
    await expect(conflictOnNicknameViolation(async () => 'row')).resolves.toBe('row');
  });

  it('answers 409 when the active-nickname index rejects the write', async () => {
    const write = () => Promise.reject(uniqueViolationFromIndex(DEPLOYMENT_ACTIVE_NICKNAME_INDEX));
    await expect(conflictOnNicknameViolation(write)).rejects.toBeInstanceOf(ConflictException);
    await expect(conflictOnNicknameViolation(write)).rejects.toMatchObject({
      status: 409,
      message: DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE,
    });
  });

  it('lets another index\u2019s unique violation and any other failure through unchanged', async () => {
    const other = uniqueViolationFromIndex('Deployment_active_server_unique');
    await expect(conflictOnNicknameViolation(() => Promise.reject(other))).rejects.toBe(other);
    const failure = new Error('connection reset');
    await expect(conflictOnNicknameViolation(() => Promise.reject(failure))).rejects.toBe(failure);
  });
});
