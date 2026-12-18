export type MaintenanceScope = 'device' | 'zone';

export interface MaintenanceWindowRow {
  message: string | null;
  expectedEndAt?: Date | null;
}

export interface MaintenanceNotice {
  scope: MaintenanceScope;
  message: string;
  expectedEndAt: Date | null;
}

const FALLBACK_MESSAGE: Record<MaintenanceScope, string> = {
  device: 'This server is under maintenance',
  zone: 'This data center is under maintenance',
};

/** A device window takes precedence over its zone's; the zone message fills in when the device window has none. */
export function activeMaintenanceNotice(
  deviceWindow: MaintenanceWindowRow | null,
  zoneWindow: MaintenanceWindowRow | null,
): MaintenanceNotice | null {
  if (deviceWindow) {
    return {
      scope: 'device',
      message: deviceWindow.message || zoneWindow?.message || FALLBACK_MESSAGE.device,
      expectedEndAt: deviceWindow.expectedEndAt ?? null,
    };
  }
  if (zoneWindow) {
    return {
      scope: 'zone',
      message: zoneWindow.message || FALLBACK_MESSAGE.zone,
      expectedEndAt: zoneWindow.expectedEndAt ?? null,
    };
  }
  return null;
}
