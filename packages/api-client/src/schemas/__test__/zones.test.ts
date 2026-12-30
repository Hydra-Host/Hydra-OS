import { DhcpMode, IpamRole, ZoneNetworkType } from '@repo/database/enums';
import { describe, expect, it } from 'vitest';
import {
  AddressInputSchema,
  ContactInputSchema,
  CreateZoneRequestSchema,
  UpdateZoneNameSchema,
  ZoneDhcpPrefixSummarySchema,
  ExistingOrganizationContactAssignmentSchema,
  ZoneApprovalStateSchema,
  ZoneInventorySchema,
  ZoneListItemSchema,
  ZoneListQuerySchema,
  ZoneNetworkTypeSchema,
  ZoneSchema,
  ZoneVrrpPrefixSummarySchema,
} from '../zones';
import { PERSON_NAME_RULES } from '../person-name';

describe('ZoneDhcpPrefixSummarySchema', () => {
  const validSummary = {
    prefixId: '550e8400-e29b-41d4-a716-446655440000',
    cidr: '10.0.0.0/24',
    role: 'PRIMARY',
    dhcpMode: 'AUTHORITATIVE',
    dhcpEligible: true,
  };

  it('accepts a valid summary with all fields populated', () => {
    const result = ZoneDhcpPrefixSummarySchema.parse(validSummary);
    expect(result.prefixId).toBe(validSummary.prefixId);
    expect(result.cidr).toBe('10.0.0.0/24');
    expect(result.role).toBe('PRIMARY');
    expect(result.dhcpMode).toBe('AUTHORITATIVE');
    expect(result.dhcpEligible).toBe(true);
  });

  it('accepts null role and null dhcpMode', () => {
    const result = ZoneDhcpPrefixSummarySchema.parse({
      ...validSummary,
      role: null,
      dhcpMode: null,
    });
    expect(result.role).toBeNull();
    expect(result.dhcpMode).toBeNull();
  });

  it('accepts every IpamRole the canonical schema defines', () => {
    for (const role of Object.values(IpamRole)) {
      expect(ZoneDhcpPrefixSummarySchema.parse({ ...validSummary, role }).role).toBe(role);
    }
  });

  it('accepts every DhcpMode the canonical schema defines', () => {
    for (const dhcpMode of Object.values(DhcpMode)) {
      expect(ZoneDhcpPrefixSummarySchema.parse({ ...validSummary, dhcpMode }).dhcpMode).toBe(dhcpMode);
    }
  });

  it('rejects an invalid IpamRole', () => {
    expect(() => ZoneDhcpPrefixSummarySchema.parse({ ...validSummary, role: 'INVALID' })).toThrow();
  });

  it('rejects an invalid DhcpMode', () => {
    expect(() => ZoneDhcpPrefixSummarySchema.parse({ ...validSummary, dhcpMode: 'DISABLED' })).toThrow();
  });

  it('rejects missing required fields', () => {
    expect(() => ZoneDhcpPrefixSummarySchema.parse({})).toThrow();
    expect(() => ZoneDhcpPrefixSummarySchema.parse({ prefixId: 'x' })).toThrow();
  });

  it('rejects non-boolean dhcpEligible', () => {
    expect(() => ZoneDhcpPrefixSummarySchema.parse({ ...validSummary, dhcpEligible: 'yes' })).toThrow();
  });

  it('rejects a non-UUID prefixId', () => {
    expect(() => ZoneDhcpPrefixSummarySchema.parse({ ...validSummary, prefixId: 'not-a-uuid' })).toThrow();
    expect(() => ZoneDhcpPrefixSummarySchema.parse({ ...validSummary, prefixId: '123' })).toThrow();
  });
});

describe('ZoneVrrpPrefixSummarySchema', () => {
  const validSummary = {
    prefixId: '550e8400-e29b-41d4-a716-446655440000',
    cidr: '10.0.0.0/24',
    role: 'PRIMARY',
    vip: '10.0.0.1/24',
    ifaceByBridge: { 'bridge-1': 'eth0' },
  };

  it('accepts a valid summary with all fields populated', () => {
    const result = ZoneVrrpPrefixSummarySchema.parse(validSummary);
    expect(result.prefixId).toBe(validSummary.prefixId);
    expect(result.cidr).toBe('10.0.0.0/24');
    expect(result.role).toBe('PRIMARY');
    expect(result.vip).toBe('10.0.0.1/24');
    expect(result.ifaceByBridge).toEqual({ 'bridge-1': 'eth0' });
  });

  it('accepts null role and null vip', () => {
    const result = ZoneVrrpPrefixSummarySchema.parse({
      ...validSummary,
      role: null,
      vip: null,
    });
    expect(result.role).toBeNull();
    expect(result.vip).toBeNull();
  });

  it('accepts an empty ifaceByBridge map', () => {
    const result = ZoneVrrpPrefixSummarySchema.parse({ ...validSummary, ifaceByBridge: {} });
    expect(result.ifaceByBridge).toEqual({});
  });

  it('accepts every IpamRole the canonical schema defines', () => {
    for (const role of Object.values(IpamRole)) {
      expect(ZoneVrrpPrefixSummarySchema.parse({ ...validSummary, role }).role).toBe(role);
    }
  });

  it('rejects an invalid IpamRole', () => {
    expect(() => ZoneVrrpPrefixSummarySchema.parse({ ...validSummary, role: 'INVALID' })).toThrow();
  });

  it('rejects missing required fields', () => {
    expect(() => ZoneVrrpPrefixSummarySchema.parse({})).toThrow();
    expect(() => ZoneVrrpPrefixSummarySchema.parse({ prefixId: 'x' })).toThrow();
  });

  it('rejects a non-UUID prefixId', () => {
    expect(() => ZoneVrrpPrefixSummarySchema.parse({ ...validSummary, prefixId: 'not-a-uuid' })).toThrow();
    expect(() => ZoneVrrpPrefixSummarySchema.parse({ ...validSummary, prefixId: '123' })).toThrow();
  });

  it('rejects non-string values in ifaceByBridge', () => {
    expect(() => ZoneVrrpPrefixSummarySchema.parse({ ...validSummary, ifaceByBridge: { br0: 123 } })).toThrow();
  });
});

describe('ZoneNetworkTypeSchema', () => {
  it.each(Object.values(ZoneNetworkType))('accepts %s', (networkType) => {
    expect(ZoneNetworkTypeSchema.parse(networkType)).toBe(networkType);
  });

  it('rejects an unknown value', () => {
    expect(() => ZoneNetworkTypeSchema.parse('VLAN')).toThrow();
  });
});

describe('ZoneListQuerySchema', () => {
  it('accepts region and colocation filters as uuids', () => {
    const regionId = '11111111-1111-4111-8111-111111111111';

    expect(ZoneListQuerySchema.parse({ regionId }).regionId).toBe(regionId);
    expect(ZoneListQuerySchema.safeParse({ colocationId: 'not-a-uuid' }).success).toBe(false);
  });
});

describe('ZoneSchema', () => {
  const zone = {
    id: 'zone-1',
    name: 'DC1',
    organizationId: 'org-1',
    organization: { id: '11111111-1111-4111-8111-111111111111', name: 'Acme' },
    region: null,
    colocation: null,
    primaryAddress: null,
    shippingAddress: null,
    approvalState: 'APPROVED',
    bridges: [],
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-02T00:00:00.000Z',
  };

  it('accepts a zone with its organization and no region or colocation', () => {
    const result = ZoneSchema.parse(zone);
    expect(result.organization.name).toBe('Acme');
    expect(result.region).toBeNull();
    expect(result.colocation).toBeNull();
  });

  it('rejects a zone without its organization', () => {
    const { organization: _organization, ...withoutOrganization } = zone;
    expect(ZoneSchema.safeParse(withoutOrganization).success).toBe(false);
  });

  it('rejects a zone without its approval state', () => {
    const { approvalState: _approvalState, ...withoutApprovalState } = zone;
    expect(ZoneSchema.safeParse(withoutApprovalState).success).toBe(false);
  });

  it('accepts a colocation with its facility', () => {
    const colocation = {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Cage 4',
      facility: { id: '33333333-3333-4333-8333-333333333333', name: 'Equinix DC5' },
    };
    expect(ZoneSchema.parse({ ...zone, colocation }).colocation?.facility?.name).toBe('Equinix DC5');
  });
});

describe('ZoneListItemSchema', () => {
  const item = {
    id: 'zone-1',
    name: 'DC1',
    organizationId: 'org-1',
    region: null,
    primaryAddress: null,
    contactCount: 0,
    deviceCount: 0,
    rackCount: 0,
    approvalState: 'PENDING',
    createdAt: '2026-10-01T00:00:00.000Z',
  };

  it('accepts a pending zone', () => {
    expect(ZoneListItemSchema.parse(item).approvalState).toBe('PENDING');
  });

  it('rejects a zone without its approval state', () => {
    const { approvalState: _approvalState, ...withoutApprovalState } = item;
    expect(ZoneListItemSchema.safeParse(withoutApprovalState).success).toBe(false);
  });
});

describe('ZoneApprovalStateSchema', () => {
  it('accepts the database states and rejects any other value', () => {
    expect(ZoneApprovalStateSchema.safeParse('PENDING').success).toBe(true);
    expect(ZoneApprovalStateSchema.safeParse('APPROVED').success).toBe(true);
    expect(ZoneApprovalStateSchema.safeParse('REJECTED').success).toBe(false);
  });
});

describe('ZoneInventorySchema', () => {
  const inventory = {
    devicesByRole: [{ role: 'Server', count: 3 }],
    unrackedByRole: [{ role: null, count: 1 }],
    racks: 2,
    cables: 4,
    interfaces: 8,
    prefixes: 1,
    vlans: 1,
    ipRanges: 0,
    circuits: 0,
    bgpSessions: 0,
    clusters: 0,
  };

  it('accepts every count', () => {
    expect(ZoneInventorySchema.parse(inventory)).toEqual(inventory);
  });

  it('rejects a non-integer count', () => {
    expect(ZoneInventorySchema.safeParse({ ...inventory, racks: 1.5 }).success).toBe(false);
  });
});

const CREATE_ZONE_REQUEST = {
  primaryAddress: {
    addressLineOne: '1 Main St',
    city: 'Phoenix',
    countryCode: 'US',
    latitude: 33.45,
    longitude: -112.07,
    timezone: 'America/Phoenix',
  },
  contacts: [
    {
      name: 'Jo',
      title: 'Ops',
      email: 'jo@acme.test',
      phone: '+12125551234',
      contactType: 'Main',
      isShippingContact: true,
    },
  ],
};

function createZoneNameIssues(name: string): string[] {
  const result = CreateZoneRequestSchema.safeParse({ ...CREATE_ZONE_REQUEST, name });
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

function updateZoneNameIssues(name: string): string[] {
  const result = UpdateZoneNameSchema.safeParse({ name });
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

describe('CreateZoneRequestSchema contacts', () => {
  it('accepts a copy of an organization contact', () => {
    const parsed = CreateZoneRequestSchema.parse({
      ...CREATE_ZONE_REQUEST,
      name: 'Austin',
      contacts: [
        {
          existingContactId: '3f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e7f',
          contactType: 'Technical',
          isShippingContact: true,
        },
      ],
    });

    expect(parsed.contacts).toEqual([
      {
        existingContactId: '3f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e7f',
        contactType: 'Technical',
        isShippingContact: true,
      },
    ]);
  });

  it('still accepts a typed contact', () => {
    expect(CreateZoneRequestSchema.parse({ ...CREATE_ZONE_REQUEST, name: 'Austin' }).contacts).toEqual(
      CREATE_ZONE_REQUEST.contacts,
    );
  });

  it('keeps title and phone overrides on an assignment, trimmed', () => {
    const parsed = CreateZoneRequestSchema.parse({
      ...CREATE_ZONE_REQUEST,
      name: 'Austin',
      contacts: [
        {
          existingContactId: '3f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e7f',
          contactType: 'Technical',
          isShippingContact: false,
          title: '  Site Manager  ',
          phone: '+15125550100',
        },
      ],
    });

    expect(parsed.contacts).toEqual([
      {
        existingContactId: '3f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e7f',
        contactType: 'Technical',
        isShippingContact: false,
        title: 'Site Manager',
        phone: '+15125550100',
      },
    ]);
  });

  it('rejects a whitespace-only title override with the override message', () => {
    const result = CreateZoneRequestSchema.safeParse({
      ...CREATE_ZONE_REQUEST,
      name: 'Austin',
      contacts: [
        {
          existingContactId: '3f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e7f',
          contactType: 'Main',
          isShippingContact: false,
          title: '   ',
        },
      ],
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toContain('Title override cannot be empty');
  });

  it('rejects a non-UUID existingContactId', () => {
    const result = CreateZoneRequestSchema.safeParse({
      ...CREATE_ZONE_REQUEST,
      name: 'Austin',
      contacts: [{ existingContactId: 'not-a-uuid', contactType: 'Main', isShippingContact: false }],
    });

    expect(result.success).toBe(false);
  });

  it('resolves a hybrid payload to the typed contact and drops existingContactId (union first match)', () => {
    const parsed = CreateZoneRequestSchema.parse({
      ...CREATE_ZONE_REQUEST,
      name: 'Austin',
      contacts: [
        {
          name: 'Ada',
          title: 'Net',
          email: 'ada@acme.test',
          phone: '+15125550123',
          contactType: 'Main',
          isShippingContact: true,
          existingContactId: '3f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e7f',
        },
      ],
    });

    expect(parsed.contacts).toEqual([
      {
        name: 'Ada',
        title: 'Net',
        email: 'ada@acme.test',
        phone: '+15125550123',
        contactType: 'Main',
        isShippingContact: true,
      },
    ]);
  });
});

describe('CreateZoneRequestSchema.name', () => {
  it('trims surrounding whitespace', () => {
    expect(CreateZoneRequestSchema.parse({ ...CREATE_ZONE_REQUEST, name: '  Austin  ' }).name).toBe('Austin');
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
  ])('rejects an %s name as required', (_label, name) => {
    expect(createZoneNameIssues(name)).toEqual(['Zone name is required']);
  });

  it('accepts 100 characters', () => {
    expect(createZoneNameIssues('a'.repeat(100))).toEqual([]);
  });

  it('accepts 100 characters with surrounding whitespace', () => {
    expect(createZoneNameIssues(` ${'a'.repeat(100)} `)).toEqual([]);
  });

  it('rejects 101 characters with the limit in the message', () => {
    expect(createZoneNameIssues('a'.repeat(101))).toEqual(['Zone name must be at most 100 characters']);
  });
});

describe('UpdateZoneNameSchema.name', () => {
  it('trims surrounding whitespace', () => {
    expect(UpdateZoneNameSchema.parse({ name: '  Austin  ' }).name).toBe('Austin');
  });

  it('rejects a whitespace-only name as required', () => {
    expect(updateZoneNameIssues('   ')).toEqual(['Zone name is required']);
  });

  it('accepts 100 characters and rejects 101', () => {
    expect(updateZoneNameIssues('a'.repeat(100))).toEqual([]);
    expect(updateZoneNameIssues('a'.repeat(101))).toEqual(['Zone name must be at most 100 characters']);
  });
});

describe('AddressInputSchema', () => {
  const address = {
    addressLineOne: '1 Main St',
    city: 'Phoenix',
    countryCode: 'US',
    latitude: 33.45,
    longitude: -112.07,
    timezone: 'America/Phoenix',
  };

  it('accepts a known country code', () => {
    expect(AddressInputSchema.safeParse(address).success).toBe(true);
  });

  it('an empty countryCode is a field issue, not a throw', () => {
    const result = AddressInputSchema.safeParse({ ...address, countryCode: '' });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path)).toContainEqual(['countryCode']);
  });

  it('a malformed countryCode is a field issue, not a throw', () => {
    const result = AddressInputSchema.safeParse({ ...address, countryCode: 'u$' });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path)).toContainEqual(['countryCode']);
  });

  it('rejects an unknown alpha-2 code', () => {
    expect(AddressInputSchema.safeParse({ ...address, countryCode: 'QQ' }).success).toBe(false);
  });
});

describe('contact person-name fields', () => {
  const contact = CREATE_ZONE_REQUEST.contacts[0];
  const assignment = {
    existingContactId: '3f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e7f',
    contactType: 'Technical',
    isShippingContact: false,
  };
  const messagesOf = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
    result.error?.issues.map((issue) => issue.message) ?? [];

  it("accepts an apostrophe, a hyphen and a non-Latin name and title", () => {
    expect(ContactInputSchema.safeParse({ ...contact, name: "Siobhán O'Brien-Díaz", title: 'Directeur technique' }).success).toBe(true);
    expect(ContactInputSchema.safeParse({ ...contact, name: '山田 太郎', title: 'مدير' }).success).toBe(true);
  });

  it.each([
    ['a line break', 'Jo\nLee', 'U+000A'],
    ['a direction control', 'Jo\u202ELee', 'U+202E'],
    ['an angle bracket', 'Jo <b>', '< >'],
  ])('rejects %s in a contact name', (_label, name, token) => {
    expect(messagesOf(ContactInputSchema.safeParse({ ...contact, name }))).toEqual([
      `Name contains characters that are not allowed: ${token}`,
    ]);
  });

  it('states the character rule in the published description of each name and title field', () => {
    expect(ContactInputSchema.shape.name.description).toContain(PERSON_NAME_RULES);
    expect(ContactInputSchema.shape.title.description).toContain(PERSON_NAME_RULES);
    expect(ExistingOrganizationContactAssignmentSchema.shape.title.description).toContain(PERSON_NAME_RULES);
  });

  it('rejects a refused character in a contact title', () => {
    expect(messagesOf(ContactInputSchema.safeParse({ ...contact, title: 'Ops\tLead' }))).toEqual([
      'Title contains characters that are not allowed: U+0009',
    ]);
  });

  it('rejects a refused character in the title override of an assignment', () => {
    expect(messagesOf(ExistingOrganizationContactAssignmentSchema.safeParse({ ...assignment, title: 'Lead\u200F' }))).toEqual([
      'Title contains characters that are not allowed: U+200F',
    ]);
    expect(ExistingOrganizationContactAssignmentSchema.safeParse({ ...assignment, title: 'Site Manager' }).success).toBe(true);
  });

  it('refuses a zone create that carries such a contact name', () => {
    const result = CreateZoneRequestSchema.safeParse({
      ...CREATE_ZONE_REQUEST,
      name: 'Austin',
      contacts: [{ ...contact, name: 'Jo\nLee' }],
    });
    expect(result.success).toBe(false);
    const messages = result.error?.issues.flatMap((issue) =>
      issue.code === 'invalid_union'
        ? issue.unionErrors.flatMap((unionError) => unionError.issues.map((inner) => inner.message))
        : [issue.message],
    );
    expect(messages).toContain('Name contains characters that are not allowed: U+000A');
  });

  it('refuses a stored contact name that carries a refused character when it is saved unchanged', () => {
    const stored = { ...contact, name: 'Jo\u202ELee', title: 'Ops\tLead' };
    expect(messagesOf(ContactInputSchema.safeParse(stored))).toEqual([
      'Name contains characters that are not allowed: U+202E',
      'Title contains characters that are not allowed: U+0009',
    ]);
  });
});
