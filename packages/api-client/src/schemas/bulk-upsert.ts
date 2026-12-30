import { z } from 'zod';

export const BULK_UPSERT_TABLE_NAMES = [
  'Device',
  'DeviceRackAssignment',
  'DeviceComponent',
  'Server',
  'Switch',
  'Router',
  'Pdu',
  'PatchPanel',
  'Rack',
  'Interface',
  'FrontPort',
  'RearPort',
  'ConsolePort',
  'ConsoleServerPort',
  'PowerPort',
  'PowerOutlet',
  'Cable',
  'CableTermination',
  'Vrf',
  'Prefix',
  'IpAddress',
  'IpRange',
  'Vlan',
] as const;
export type BulkUpsertTableName = (typeof BULK_UPSERT_TABLE_NAMES)[number];

export const BulkUpsertResponseSchema = z.object({
  table: z.string().describe('Table the rows were written to'),
  rows: z.number().int().describe('Rows inserted or updated'),
});
export type BulkUpsertResponse = z.infer<typeof BulkUpsertResponseSchema>;

export const BulkUpsertErrorSchema = z.object({
  statusCode: z.number().describe('HTTP status code'),
  message: z.string().describe('Rejection text, from Postgres when sqlState is present'),
  sqlState: z.string().optional().describe('Postgres SQLSTATE of the rejection, for example 23505'),
  detail: z.string().optional().describe('Postgres detail line, for example the key that already exists'),
  constraint: z.string().optional().describe('Name of the violated constraint'),
  column: z.string().optional().describe('Column the rejection names'),
  where: z.string().optional().describe('Where Postgres stopped, including the CSV line number for a rejected row'),
});
export type BulkUpsertError = z.infer<typeof BulkUpsertErrorSchema>;
