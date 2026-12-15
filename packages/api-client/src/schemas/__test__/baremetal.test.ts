import { describe, expect, it } from 'vitest';

import { baremetalRoutes } from '../../contract/baremetal';
import {
  CreateReservationInviteRequestSchema,
  DiagnosticLogsStateSchema,
  EditReservationInviteRequestSchema,
  OperatorServerSchema,
  OperatorServersQuerySchema,
  OperatorServersResponseSchema,
  ServerFilterOptionsQuerySchema,
  ServerSchema,
  ServersQuerySchema,
  UpdateServerInfoRequestSchema,
} from '../baremetal';

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_DEVICE_ID = '22222222-2222-4222-8222-222222222222';

const REFUSED_DEVICE_LISTS: Array<[string, string[]]> = [
  ['an empty list', []],
  ['two device ids', [DEVICE_ID, OTHER_DEVICE_ID]],
  ['a non-UUID id', ['dev-1']],
];

const VALID_CREATE = {
  inviterEmail: 'admin@example.com',
  inviteeEmail: 'buyer@example.com',
  organizationId: 'org-1',
  price: 100,
  billingFrequency: 'MONTHLY',
  dateExpires: new Date(),
  deviceIds: [DEVICE_ID],
};

const VALID_EDIT = {
  price: 100,
  billingFrequency: 'MONTHLY',
  dateExpires: new Date(),
  deviceIds: [DEVICE_ID],
};

describe('CreateReservationInviteRequestSchema', () => {
  it('accepts a valid invite', () => {
    expect(CreateReservationInviteRequestSchema.safeParse(VALID_CREATE).success).toBe(true);
  });

  it.each(['inviterEmail', 'inviteeEmail'])('rejects an invalid %s', (field) => {
    expect(CreateReservationInviteRequestSchema.safeParse({ ...VALID_CREATE, [field]: 'not-an-email' }).success).toBe(
      false,
    );
  });

  it('rejects a negative price', () => {
    expect(CreateReservationInviteRequestSchema.safeParse({ ...VALID_CREATE, price: -1 }).success).toBe(false);
  });

  it.each(REFUSED_DEVICE_LISTS)('rejects %s', (_label, deviceIds) => {
    expect(CreateReservationInviteRequestSchema.safeParse({ ...VALID_CREATE, deviceIds }).success).toBe(false);
  });

  it('names the one-device rule when given two device ids', () => {
    const result = CreateReservationInviteRequestSchema.safeParse({
      ...VALID_CREATE,
      deviceIds: [DEVICE_ID, OTHER_DEVICE_ID],
    });
    expect(result.error?.issues[0]?.message).toBe('An invite holds one device; create separate invites for more');
  });

  it('asks for one device when given an empty list', () => {
    const result = CreateReservationInviteRequestSchema.safeParse({ ...VALID_CREATE, deviceIds: [] });
    expect(result.error?.issues[0]?.message).toBe('An invite needs one device');
  });
});

describe('EditReservationInviteRequestSchema', () => {
  it('accepts a valid edit', () => {
    expect(EditReservationInviteRequestSchema.safeParse(VALID_EDIT).success).toBe(true);
  });

  it('rejects a negative price', () => {
    expect(EditReservationInviteRequestSchema.safeParse({ ...VALID_EDIT, price: -5 }).success).toBe(false);
  });

  it.each(REFUSED_DEVICE_LISTS)('rejects %s', (_label, deviceIds) => {
    expect(EditReservationInviteRequestSchema.safeParse({ ...VALID_EDIT, deviceIds }).success).toBe(false);
  });

  it('names the one-device rule when given two device ids', () => {
    const result = EditReservationInviteRequestSchema.safeParse({
      ...VALID_EDIT,
      deviceIds: [DEVICE_ID, OTHER_DEVICE_ID],
    });
    expect(result.error?.issues[0]?.message).toBe('An invite holds one device; create separate invites for more');
  });

  it('asks for one device when given an empty list', () => {
    const result = EditReservationInviteRequestSchema.safeParse({ ...VALID_EDIT, deviceIds: [] });
    expect(result.error?.issues[0]?.message).toBe('An invite needs one device');
  });
});

describe('ServersQuerySchema decommissioned flag', () => {
  it.each([
    ['false', false],
    ['0', false],
    ['true', true],
    ['1', true],
  ])('parses decommissioned=%s to %s', (input, expected) => {
    const result = ServersQuerySchema.safeParse({ decommissioned: input });
    expect(result.success).toBe(true);
    expect(result.success && result.data.decommissioned).toBe(expected);
  });

  it('leaves decommissioned undefined when omitted', () => {
    const result = ServersQuerySchema.safeParse({});
    expect(result.success).toBe(true);
    expect(result.success && result.data.decommissioned).toBeUndefined();
  });

  it('rejects an empty-string decommissioned value', () => {
    expect(ServersQuerySchema.safeParse({ decommissioned: '' }).success).toBe(false);
  });
});

describe('ServersQuerySchema status (display label)', () => {
  it('accepts any displayed Status label, not just Device.status enum tokens', () => {
    expect(ServersQuerySchema.safeParse({ status: 'Queued' }).success).toBe(true);
    expect(ServersQuerySchema.safeParse({ status: 'Off Market' }).success).toBe(true);
    expect(ServersQuerySchema.safeParse({ status: 'active' }).success).toBe(true);
  });
});

describe('ServerFilterOptionsQuerySchema role enum', () => {
  it('rejects a non-enum role (would otherwise reach ::"DeviceRole" cast → 500)', () => {
    expect(ServerFilterOptionsQuerySchema.safeParse({ role: 'BOGUS' }).success).toBe(false);
  });

  it('accepts a valid role case-insensitively', () => {
    const result = ServerFilterOptionsQuerySchema.safeParse({ role: 'server' });
    expect(result.success).toBe(true);
    expect(result.success && result.data.role).toBe('Server');
  });
});

const VALID_SERVER = {
  id: 'dev-1',
  name: 'srv-1',
  role: 'Server',
  zoneName: 'zone-1',
  zoneId: null,
  status: { value: 'active', label: 'Active' },
  powerStatus: { value: 'on', label: 'On' },
  customer: {},
  dcim: {},
  listing: {
    onDemandPrice: { perMonth: {}, perWeek: {}, perHour: {} },
    interruptiblePrice: { perMonth: {}, perWeek: {}, perHour: {} },
  },
  networking: {},
  serial: null,
  systemSerial: null,
  chassisSerial: null,
  assetTag: null,
  description: null,
  zone: null,
  rackAssignment: null,
  deviceModel: null,
  supplier: null,
  primaryIp4: null,
  primaryIp6: null,
  oobIp: null,
  tags: [],
  counts: {
    interfaces: 0,
    consolePorts: 0,
    consoleServerPorts: 0,
    powerPorts: 0,
    powerOutlets: 0,
    frontPorts: 0,
    rearPorts: 0,
    cables: 0,
  },
  interfaces: [],
  specs: { cpu: {}, gpu: {}, memory: {}, storage: {} },
  tenant: { name: 'Acme', slug: 'acme', id: 'org-1' },
  availableBaseLayers: [],
  availableComponentLayersByBase: {},
  storageLayouts: { configs: [], default: {} },
  defaultDiskLayouts: [],
  isHealthy: null,
  deletedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

describe('UpdateServerInfoRequestSchema live OS', () => {
  it('accepts a live OS slug', () => {
    expect(UpdateServerInfoRequestSchema.safeParse({ liveOs: 'brokkr-live-light' }).success).toBe(true);
  });

  it('accepts null to clear the server live OS', () => {
    expect(UpdateServerInfoRequestSchema.safeParse({ liveOs: null }).success).toBe(true);
  });

  it('accepts a body without a live OS', () => {
    expect(UpdateServerInfoRequestSchema.safeParse({}).success).toBe(true);
  });

  it('rejects a slug outside the live OS set', () => {
    expect(UpdateServerInfoRequestSchema.safeParse({ liveOs: 'ubuntu-rescue-os' }).success).toBe(false);
  });
});

describe('ServerSchema', () => {
  it('accepts a well-formed server with an empty interfaces array', () => {
    expect(ServerSchema.safeParse(VALID_SERVER).success).toBe(true);
  });

  it('accepts a server carrying a populated interface', () => {
    const withIface = {
      ...VALID_SERVER,
      interfaces: [
        {
          name: 'eth0',
          mac_address: '00:11:22:33:44:55',
          mark_connected: true,
          enabled: true,
          mgmt_only: false,
          ip_addresses: [],
        },
      ],
    };
    expect(ServerSchema.safeParse(withIface).success).toBe(true);
  });

  it.each(['interfaces', 'tenant', 'status', 'specs', 'listing'] as const)('rejects a server missing %s', (field) => {
    const { [field]: _omitted, ...rest } = VALID_SERVER;
    expect(ServerSchema.safeParse(rest).success).toBe(false);
  });

  it('accepts an active deployment carrying its id', () => {
    const withDeployment = { ...VALID_SERVER, deployment: { id: 'dep-1', deployerEmail: null, reservation: null } };
    expect(ServerSchema.safeParse(withDeployment).success).toBe(true);
  });

  it('rejects an active deployment without an id', () => {
    const withoutId = { ...VALID_SERVER, deployment: { deployerEmail: null, reservation: null } };
    expect(ServerSchema.safeParse(withoutId).success).toBe(false);
  });
});

describe('DiagnosticLogsStateSchema', () => {
  it('accepts the fail and warn levels that drive the red and amber indicator', () => {
    expect(DiagnosticLogsStateSchema.safeParse({ level: 'fail', reviewed: false }).success).toBe(true);
    expect(DiagnosticLogsStateSchema.safeParse({ level: 'warn', reviewed: true }).success).toBe(true);
  });

  it('rejects host-tool verdicts that must never light the indicator', () => {
    expect(DiagnosticLogsStateSchema.safeParse({ level: 'ok', reviewed: false }).success).toBe(false);
    expect(DiagnosticLogsStateSchema.safeParse({ level: 'unknown', reviewed: false }).success).toBe(false);
  });

  it('requires the review state so the customer indicator can pick sent or reviewed', () => {
    expect(DiagnosticLogsStateSchema.safeParse({ level: 'fail' }).success).toBe(false);
  });

  it('lets server list rows carry a state, null, or omit it on single-server responses', () => {
    expect(
      ServerSchema.safeParse({ ...VALID_SERVER, diagnosticLogs: { level: 'warn', reviewed: false } }).success,
    ).toBe(true);
    expect(ServerSchema.safeParse({ ...VALID_SERVER, diagnosticLogs: null }).success).toBe(true);
    expect(ServerSchema.safeParse(VALID_SERVER).success).toBe(true);
  });
});

const VALID_OPERATOR_SERVER = {
  id: 'dev-1',
  name: 'gpu-0001',
  zoneName: 'us-east-1',
  gpuModel: 'H100',
  gpuCount: 8,
};

describe('OperatorServerSchema', () => {
  it('accepts a full row', () => {
    expect(OperatorServerSchema.safeParse(VALID_OPERATOR_SERVER).success).toBe(true);
  });

  it('accepts a server with no zone and no GPU', () => {
    expect(
      OperatorServerSchema.safeParse({ ...VALID_OPERATOR_SERVER, zoneName: null, gpuModel: null, gpuCount: 0 }).success,
    ).toBe(true);
  });

  it.each(['id', 'name', 'zoneName', 'gpuModel', 'gpuCount'])('rejects a row without %s', (field) => {
    const row = Object.fromEntries(Object.entries(VALID_OPERATOR_SERVER).filter(([name]) => name !== field));
    expect(OperatorServerSchema.safeParse(row).success).toBe(false);
  });

  it('rejects a GPU count that is not an integer', () => {
    expect(OperatorServerSchema.safeParse({ ...VALID_OPERATOR_SERVER, gpuCount: 1.5 }).success).toBe(false);
    expect(OperatorServerSchema.safeParse({ ...VALID_OPERATOR_SERVER, gpuCount: null }).success).toBe(false);
  });
});

describe('OperatorServersResponseSchema', () => {
  const meta = { page: 1, pageSize: 25, totalItems: 1, totalPages: 1 };

  it('accepts a page of rows with its pagination meta', () => {
    expect(OperatorServersResponseSchema.safeParse({ data: [VALID_OPERATOR_SERVER], meta }).success).toBe(true);
  });

  it('rejects a page that holds a malformed row or no meta', () => {
    expect(OperatorServersResponseSchema.safeParse({ data: [{ id: 'dev-1' }], meta }).success).toBe(false);
    expect(OperatorServersResponseSchema.safeParse({ data: [VALID_OPERATOR_SERVER] }).success).toBe(false);
  });
});

describe('OperatorServersQuerySchema', () => {
  it('defaults the page to 1 and coerces the query strings', () => {
    expect(OperatorServersQuerySchema.parse({})).toEqual({ page: 1 });
    expect(OperatorServersQuerySchema.parse({ page: '3', pageSize: '50', search: 'gpu' })).toEqual({
      page: 3,
      pageSize: 50,
      search: 'gpu',
    });
  });

  it.each([{ page: 0 }, { page: 1.5 }, { pageSize: 0 }, { pageSize: 101 }])('rejects %o', (query) => {
    expect(OperatorServersQuerySchema.safeParse(query).success).toBe(false);
  });

  it('rejects a search that is too long or holds a NUL character', () => {
    expect(OperatorServersQuerySchema.safeParse({ search: 'a'.repeat(201) }).success).toBe(false);
    expect(OperatorServersQuerySchema.safeParse({ search: 'gpu\0' }).success).toBe(false);
  });

  it('drops the sort and the filters of the shared pagination query', () => {
    expect(OperatorServersQuerySchema.parse({ sort: 'name:desc', filters: 'status:eq:Inventory' })).toEqual({
      page: 1,
    });
  });
});

describe('baremetal reservation invite routes', () => {
  it('create and edit declare 400 for a refused request', () => {
    for (const route of [baremetalRoutes.createReservationInvite, baremetalRoutes.editReservationInvite]) {
      expect(route.responses[400].safeParse({ statusCode: 400, message: 'refused' }).success).toBe(true);
    }
  });
});

describe('baremetal lifecycle routes', () => {
  it('power and provision declare 409 for a request refused while a zctrl saga still holds the device', () => {
    for (const route of [baremetalRoutes.powerServer, baremetalRoutes.provisionBaremetalServer]) {
      expect(route.responses[409].safeParse({ statusCode: 409, message: 'still being processed' }).success).toBe(true);
    }
  });
});
