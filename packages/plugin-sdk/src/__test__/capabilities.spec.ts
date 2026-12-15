import { describe, expect, it } from 'vitest';

import {
  CAPABILITY_ITEM_PATTERN,
  CAPABILITY_KINDS,
  type CapabilitySource,
  declaredCapabilities,
  isCapabilityItem,
} from '../capabilities';

const manifest: CapabilitySource = {
  allowedGates: ['provision.authorize'],
  csp: { scriptSrc: ['https://a.example'] },
  documents: [{ paths: ['/d'], csp: { scriptSrc: ['https://a.example', "'wasm-unsafe-eval'"], workerSrc: ['blob:'] } }],
  dataAccess: 'full',
};

describe('isCapabilityItem', () => {
  it('names five kinds', () => {
    expect(CAPABILITY_KINDS).toEqual(['gate', 'csp', 'db', 'route', 'csp-staff']);
  });

  it('accepts a csp-staff item beside the csp kind', () => {
    expect(isCapabilityItem('csp-staff:https://cdn.example')).toBe(true);
    expect(isCapabilityItem('csp-staff:')).toBe(false);
    expect(CAPABILITY_ITEM_PATTERN.source).toBe('^(gate|csp|db|route|csp-staff):[^\\s;,]+$');
  });

  it('accepts the four first kinds and rejects a space, a semicolon or a comma in the item', () => {
    expect(isCapabilityItem('gate:provision.authorize')).toBe(true);
    expect(isCapabilityItem("csp:'wasm-unsafe-eval'")).toBe(true);
    expect(isCapabilityItem('db:full')).toBe(true);
    expect(isCapabilityItem('route:public:getOffers')).toBe(true);
    expect(isCapabilityItem('route:public:ALL:/api/v1/device-monitoring/prometheus/{*path}')).toBe(true);
    expect(isCapabilityItem('route:public:a b')).toBe(false);
    expect(isCapabilityItem('token:redis')).toBe(false);
    expect(isCapabilityItem('csp:a,b')).toBe(false);
    expect(isCapabilityItem('csp:a b')).toBe(false);
    expect(isCapabilityItem('csp:a;b')).toBe(false);
    expect(isCapabilityItem('gate:')).toBe(false);
  });
});

describe('declaredCapabilities', () => {
  it('lists gates first, then csp sources in declaration order, then db:full', () => {
    expect(declaredCapabilities(manifest)).toEqual([
      'gate:provision.authorize',
      'csp:https://a.example',
      "csp:'wasm-unsafe-eval'",
      'csp:blob:',
      'db:full',
    ]);
  });

  it('lists one route:public item for each public route id, after db:full', () => {
    expect(declaredCapabilities({ ...manifest, routePolicy: { public: ['getOffers', 'GET:/api/v1/x'] } })).toEqual([
      'gate:provision.authorize',
      'csp:https://a.example',
      "csp:'wasm-unsafe-eval'",
      'csp:blob:',
      'db:full',
      'route:public:getOffers',
      'route:public:GET:/api/v1/x',
    ]);
  });

  it('lists one csp-staff item for each staff source, after the route items', () => {
    expect(
      declaredCapabilities({
        csp: { scriptSrc: ['https://a.example'] },
        routePolicy: { public: ['r1'] },
        staffCsp: { scriptSrc: ['https://s.example'], connectSrc: ['https://s.example', 'https://t.example'] },
      }),
    ).toEqual(['csp:https://a.example', 'route:public:r1', 'csp-staff:https://s.example', 'csp-staff:https://t.example']);
  });

  it('lists no csp item for a staff source', () => {
    expect(declaredCapabilities({ staffCsp: { scriptSrc: ['https://s.example'] } })).toEqual([
      'csp-staff:https://s.example',
    ]);
  });

  it('lists a source of csp and of staffCsp once for each kind', () => {
    expect(
      declaredCapabilities({ csp: { imgSrc: ['https://a.example'] }, staffCsp: { imgSrc: ['https://a.example'] } }),
    ).toEqual(['csp:https://a.example', 'csp-staff:https://a.example']);
  });

  it('lists no route item for a policy with no public list', () => {
    expect(declaredCapabilities({ routePolicy: {} })).toEqual([]);
  });

  it('returns an empty list for a manifest that declares nothing', () => {
    expect(declaredCapabilities({})).toEqual([]);
  });

  it('de-duplicates a source that csp and a document both list', () => {
    const items = declaredCapabilities(manifest);
    expect(items.filter((item) => item === 'csp:https://a.example')).toHaveLength(1);
  });

  it('omits db:full when dataAccess is absent', () => {
    expect(declaredCapabilities({ ...manifest, dataAccess: undefined })).not.toContain('db:full');
  });

  it('keeps every item valid by its own grammar', () => {
    for (const item of declaredCapabilities(manifest)) {
      expect(isCapabilityItem(item)).toBe(true);
    }
  });
});
