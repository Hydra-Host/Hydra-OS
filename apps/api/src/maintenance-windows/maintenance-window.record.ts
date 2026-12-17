import { createActiveRecord } from '@repo/active-record';
import { Prisma } from '@repo/database';
import type { z } from 'zod';
import { closeWindowData, patchWindowData, type MaintenanceWindowPatch } from './maintenance-window.shared';

type MaintenanceWindowModel = 'deviceMaintenance' | 'zoneMaintenance';

/** Instance-wide rows: a window has no tenant, so every read here is deliberately unscoped. */
export function createMaintenanceWindowRecord<
  TSchema extends z.ZodObject<z.ZodRawShape>,
  TModel extends MaintenanceWindowModel,
>(schema: TSchema, modelName: TModel, targetKey: Extract<keyof z.infer<TSchema>, string>) {
  class MaintenanceWindowRecord extends createActiveRecord(schema, modelName) {
    static findActive(targetId: string): Promise<MaintenanceWindowRecord | null> {
      return this.findOneUnscoped({
        where: { [targetKey]: targetId, disabledAt: null },
        orderBy: { enabledAt: 'desc' },
      });
    }

    static listHistory(targetId: string): Promise<MaintenanceWindowRecord[]> {
      return this.findManyUnscoped({ where: { [targetKey]: targetId }, orderBy: { enabledAt: 'desc' } });
    }

    static closeActive(targetId: string, userId: string): Promise<MaintenanceWindowRecord | null> {
      return this.writeActive(targetId, closeWindowData(userId));
    }

    static updateActive(targetId: string, patch: MaintenanceWindowPatch): Promise<MaintenanceWindowRecord | null> {
      return this.writeActive(targetId, patchWindowData(patch));
    }

    // The disabledAt pin makes the write conditional, so a window a racing request already closed is left alone (404).
    static async writeActive(targetId: string, data: object): Promise<MaintenanceWindowRecord | null> {
      const active = await this.findActive(targetId);
      if (!active) return null;
      try {
        const row = await this._unscopedLooseDelegate().update({
          where: { ...active._scopeWhere(), disabledAt: null },
          data,
        });
        return this.fromRow(row);
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return null;
        throw error;
      }
    }
  }

  return MaintenanceWindowRecord;
}
