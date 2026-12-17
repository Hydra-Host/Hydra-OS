import { Controller } from '@nestjs/common';
import { contract } from '@repo/api-client';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';
import { AuditAction } from 'src/event-log/audit-action.decorator';
import { OperatorMaintenanceService } from './operator-maintenance.service';

@Controller()
export class OperatorMaintenanceController {
  constructor(private readonly service: OperatorMaintenanceService) {}

  @AuditAction({ actionKey: 'server-maintenance.enabled', resource: 'admin.servers', action: 'maintenance' })
  @TsRestHandler(contract.operatorEnableServerMaintenance)
  enableServer() {
    return tsRestHandler(contract.operatorEnableServerMaintenance, async ({ params, body }) => ({
      status: 200 as const,
      body: await this.service.enableServer(params.id, body),
    }));
  }

  @AuditAction({ actionKey: 'server-maintenance.disabled', resource: 'admin.servers', action: 'maintenance' })
  @TsRestHandler(contract.operatorDisableServerMaintenance)
  disableServer() {
    return tsRestHandler(contract.operatorDisableServerMaintenance, async ({ params }) => ({
      status: 200 as const,
      body: await this.service.disableServer(params.id),
    }));
  }

  @TsRestHandler(contract.operatorGetServerMaintenance)
  getServerStatus() {
    return tsRestHandler(contract.operatorGetServerMaintenance, async ({ params }) => ({
      status: 200 as const,
      body: await this.service.getServerStatus(params.id),
    }));
  }

  @TsRestHandler(contract.operatorListServerMaintenanceHistory)
  listServerHistory() {
    return tsRestHandler(contract.operatorListServerMaintenanceHistory, async ({ params }) => ({
      status: 200 as const,
      body: await this.service.listServerHistory(params.id),
    }));
  }

  @AuditAction({ actionKey: 'server-maintenance.updated', resource: 'admin.servers', action: 'maintenance' })
  @TsRestHandler(contract.operatorUpdateServerMaintenance)
  updateServer() {
    return tsRestHandler(contract.operatorUpdateServerMaintenance, async ({ params, body }) => ({
      status: 200 as const,
      body: await this.service.updateServer(params.id, body),
    }));
  }

  @AuditAction({ actionKey: 'zone-maintenance.enabled', resource: 'admin.zones', action: 'maintenance' })
  @TsRestHandler(contract.operatorEnableZoneMaintenance)
  enableZone() {
    return tsRestHandler(contract.operatorEnableZoneMaintenance, async ({ params, body }) => ({
      status: 200 as const,
      body: await this.service.enableZone(params.zoneId, body),
    }));
  }

  @AuditAction({ actionKey: 'zone-maintenance.disabled', resource: 'admin.zones', action: 'maintenance' })
  @TsRestHandler(contract.operatorDisableZoneMaintenance)
  disableZone() {
    return tsRestHandler(contract.operatorDisableZoneMaintenance, async ({ params }) => ({
      status: 200 as const,
      body: await this.service.disableZone(params.zoneId),
    }));
  }

  @TsRestHandler(contract.operatorGetZoneMaintenance)
  getZoneStatus() {
    return tsRestHandler(contract.operatorGetZoneMaintenance, async ({ params }) => ({
      status: 200 as const,
      body: await this.service.getZoneStatus(params.zoneId),
    }));
  }

  @TsRestHandler(contract.operatorListZoneMaintenanceHistory)
  listZoneHistory() {
    return tsRestHandler(contract.operatorListZoneMaintenanceHistory, async ({ params }) => ({
      status: 200 as const,
      body: await this.service.listZoneHistory(params.zoneId),
    }));
  }

  @AuditAction({ actionKey: 'zone-maintenance.updated', resource: 'admin.zones', action: 'maintenance' })
  @TsRestHandler(contract.operatorUpdateZoneMaintenance)
  updateZone() {
    return tsRestHandler(contract.operatorUpdateZoneMaintenance, async ({ params, body }) => ({
      status: 200 as const,
      body: await this.service.updateZone(params.zoneId, body),
    }));
  }
}
