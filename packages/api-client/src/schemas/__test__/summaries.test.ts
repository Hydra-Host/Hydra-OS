import { describe, expect, it } from 'vitest';

import * as apiClient from '../../index';
import {
  AsnSummarySchema,
  CableSummarySchema,
  CircuitSummarySchema,
  DeviceModelSummarySchema,
  IpAddressSummarySchema,
  PrefixSummarySchema,
  RackSummarySchema,
  TagSummarySchema,
  ZoneSummarySchema,
  nameSummarySchemas,
} from '../summaries';

const ID = '4f1a3c2e-8b7d-4e6f-9a0b-1c2d3e4f5a6b';
const ZONE_ID = '9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e';

describe('name summaries', () => {
  it.each(Object.entries(nameSummarySchemas))('%s parses { id, name } and rejects extra keys', (_, schema) => {
    expect(schema.safeParse({ id: ID, name: 'edge-1' }).success).toBe(true);
    expect(schema.safeParse({ id: ID, name: 'edge-1', slug: 'edge-1' }).success).toBe(false);
    expect(schema.safeParse({ id: ID }).success).toBe(false);
  });

  it('includes the zone summary', () => {
    expect(nameSummarySchemas.zone).toBe(ZoneSummarySchema);
  });

  it.each(Object.entries(nameSummarySchemas))('%s is exported from the package index', (key, schema) => {
    const exportsByName: Record<string, unknown> = { ...apiClient };
    expect(exportsByName[`${key.charAt(0).toUpperCase()}${key.slice(1)}SummarySchema`]).toBe(schema);
  });
});

describe('shape exceptions', () => {
  it('rack nests its zone summary', () => {
    expect(RackSummarySchema.safeParse({ id: ID, name: 'R01', zone: { id: ZONE_ID, name: 'dal1' } }).success).toBe(
      true,
    );
    expect(RackSummarySchema.safeParse({ id: ID, name: 'R01' }).success).toBe(false);
    expect(
      RackSummarySchema.safeParse({ id: ID, name: 'R01', zone: { id: ZONE_ID, name: 'dal1', slug: 'x' } }).success,
    ).toBe(false);
  });

  it.each([
    ['ip address', IpAddressSummarySchema, { id: ID, address: '10.0.0.1/24' }],
    ['cable', CableSummarySchema, { id: ID, label: null }],
    ['prefix', PrefixSummarySchema, { id: ID, prefix: '10.0.0.0/24' }],
    ['circuit', CircuitSummarySchema, { id: ID, cid: 'CKT-001' }],
    ['asn', AsnSummarySchema, { id: ID, asn: 64512 }],
    ['device model', DeviceModelSummarySchema, { id: ID, model: 'PowerEdge R760' }],
    ['tag', TagSummarySchema, { id: ID, name: 'Cabling Red', slug: 'cabling-red', color: 'ff0000' }],
  ])('%s parses its natural field and rejects extra keys', (_, schema, value) => {
    expect(schema.safeParse(value).success).toBe(true);
    expect(schema.safeParse({ ...value, unexpected: 'x' }).success).toBe(false);
  });

  it('tag accepts a null slug for legacy tags and an absent slug from older hubs', () => {
    expect(TagSummarySchema.safeParse({ id: ID, name: 'Legacy', slug: null, color: null }).success).toBe(true);
    expect(TagSummarySchema.safeParse({ id: ID, name: 'Legacy', color: null }).success).toBe(true);
  });

  it.each([
    ['TagSummarySchema', TagSummarySchema],
    ['RackSummarySchema', RackSummarySchema],
    ['IpAddressSummarySchema', IpAddressSummarySchema],
    ['CableSummarySchema', CableSummarySchema],
    ['PrefixSummarySchema', PrefixSummarySchema],
    ['CircuitSummarySchema', CircuitSummarySchema],
    ['AsnSummarySchema', AsnSummarySchema],
    ['DeviceModelSummarySchema', DeviceModelSummarySchema],
  ])('%s is exported from the package index', (name, schema) => {
    const exportsByName: Record<string, unknown> = { ...apiClient };
    expect(exportsByName[name]).toBe(schema);
  });
});
