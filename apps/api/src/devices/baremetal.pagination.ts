import type { Device, Gpu, MemoryConfig, Server } from '@repo/database';
import { createPaginationConfig, type ModelFieldPaths } from '@repo/database/pagination';
import { deviceListPills } from '@repo/device-domain';
import { MIB_PER_GIB } from '@repo/utils';

type DeviceField = ModelFieldPaths<Device, { server: Server; gpus: Gpu; memoryConfig: MemoryConfig }>;

// deviceStatus + status (and top-level ?status=) are pre-resolved in BaremetalRecord.findPaginated — not framework filterFields.
export const devicesPaginationConfig = createPaginationConfig<DeviceField>({
  searchableFields: [],
  filterFields: {
    role: 'role',
  },
  sortableFields: {
    name: 'name',
    nickname: 'nickname',
    // Sort keys off raw Server.lifecycleStatus (approx. the Status column's order); display remaps are ignored for sort, same as admin servers.
    status: 'server.lifecycleStatus',
    gpuCount: 'gpus._count',
    memory: 'memoryConfig.totalSizeMb',
    isListed: 'server.isListed',
    hourlyPrice: { field: 'server.hourlyPrice', nullsLast: true },
    createdAt: 'createdAt',
  },
  defaultSort: [{ field: 'name', direction: 'asc' }],
  advancedFilterFields: {
    ...deviceListPills,
    role: {
      prismaField: 'role',
      type: 'enum',
      allowedValues: ['Server'],
    },
    // Strip the `status` pill the spread contributes: framework-parsed status tuples would double-apply against the record's out-of-band handling.
    status: undefined,
    gpuModel: { prismaField: 'gpus.some.model', type: 'string' },
    memory: { prismaField: 'memoryConfig.totalSizeMb', type: 'number', valueMultiplier: MIB_PER_GIB },
    name: { prismaField: 'name', type: 'string' },
    nickname: { prismaField: 'nickname', type: 'string' },
    createdAt: { prismaField: 'createdAt', type: 'date' },
  },
});

export const operatorServersPaginationConfig = createPaginationConfig<DeviceField>({
  searchableFields: ['name'],
  sortableFields: {
    name: 'name',
  },
  defaultSort: [{ field: 'name', direction: 'asc' }],
});
