import type { BulkUpsertTableName } from '@repo/api-client';

// tables open to csv bulk upsert, each with the permission resource that already guards it
export const BULK_UPSERT_TABLES: Readonly<Record<BulkUpsertTableName, string>> = {
  Device: 'device',
  DeviceRackAssignment: 'dcim',
  DeviceComponent: 'device',
  Server: 'device',
  Switch: 'device',
  Router: 'device',
  Pdu: 'device',
  PatchPanel: 'device',
  Rack: 'dcim',
  Interface: 'dcim',
  FrontPort: 'dcim',
  RearPort: 'dcim',
  ConsolePort: 'dcim',
  ConsoleServerPort: 'dcim',
  PowerPort: 'dcim',
  PowerOutlet: 'dcim',
  Cable: 'dcim',
  CableTermination: 'dcim',
  Vrf: 'ipam',
  Prefix: 'ipam',
  IpAddress: 'ipam',
  IpRange: 'ipam',
  Vlan: 'ipam',
};
