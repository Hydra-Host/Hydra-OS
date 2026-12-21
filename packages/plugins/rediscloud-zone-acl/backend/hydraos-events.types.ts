declare module '@hydrahost/plugin-sdk' {
  interface HydraOsEventMap {
    'zone.registration-approved': {
      id: string;
    };
    'zone.deactivated': {
      id: string;
    };
    'organization.suspended': { id: string; zoneIds: string[] };
    'organization.unsuspended': { id: string; zoneIds: string[] };
  }
}

export {};
