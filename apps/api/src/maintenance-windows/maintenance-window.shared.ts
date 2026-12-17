import { z } from 'zod';

export interface MaintenanceWindowInput {
  reason: string;
  message?: string;
  expectedEndAt?: Date;
  userId: string;
}

export interface MaintenanceWindowPatch {
  reason?: string;
  message?: string | null;
  expectedEndAt?: Date | null;
}

export const maintenanceWindowFields = {
  id: z.string(),
  reason: z.string(),
  message: z.string().nullable(),
  expectedEndAt: z.date().nullable(),
  enabledAt: z.date(),
  enabledBy: z.string(),
  disabledAt: z.date().nullable(),
  disabledBy: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
};

export function openWindowData(input: MaintenanceWindowInput) {
  return {
    reason: input.reason,
    message: input.message || null,
    expectedEndAt: input.expectedEndAt ?? null,
    enabledBy: input.userId,
  };
}

export function closeWindowData(userId: string) {
  return { disabledAt: new Date(), disabledBy: userId };
}

export function patchWindowData(patch: MaintenanceWindowPatch) {
  return {
    ...(patch.reason !== undefined && { reason: patch.reason }),
    ...(patch.expectedEndAt !== undefined && { expectedEndAt: patch.expectedEndAt }),
    ...(patch.message !== undefined && { message: patch.message || null }),
  };
}
