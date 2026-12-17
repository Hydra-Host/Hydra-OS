import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { ReplaySession, Transcript } from '../transcript.js';

const base = Transcript.parse({
  '/redfish': { v1: '/redfish/v1/' },
  '/redfish/v1/Systems/1/EthernetInterfaces': { Members: [] },
  '/rest/v1/systems/1/bios/Settings': { flat: true },
});

describe('Transcript', () => {
  it('rejects a transcript that is not an endpoint map', () => {
    expect(() => Transcript.parse([])).toThrow();
    expect(() => Transcript.parse('nope')).toThrow();
  });

  it('serves an exact key without touching the query fallback', () => {
    expect(base.resolve('/redfish')).toEqual({ value: { v1: '/redfish/v1/' }, outcome: 'exact' });
  });

  it('serves the bare path for an uncaptured query and flags the downgrade', () => {
    expect(base.resolve('/redfish/v1/Systems/1/EthernetInterfaces?$expand=*($levels=1)')).toEqual({
      value: { Members: [] },
      outcome: 'downgraded',
    });
  });

  it('serves an empty document for an endpoint the crawler never captured', () => {
    expect(base.resolve('/redfish/v1/Chassis')).toEqual({ value: {}, outcome: 'missed' });
  });

  it('never normalizes a path', () => {
    expect(base.resolve('/rest/v1/systems/1/bios/Settings').outcome).toBe('exact');
    expect(base.resolve('/rest/v1/Systems/1/bios/Settings').outcome).toBe('missed');
    expect(base.resolve('/redfish/').outcome).toBe('missed');
  });

  it('overlays a view without mutating or cloning the base', () => {
    const overlaid = base.override({ '/redfish': { v1: '/other' }, '/rest/v1/systems/1/bios/Settings': undefined });

    expect(overlaid.resolve('/redfish').value).toEqual({ v1: '/other' });
    expect(overlaid.has('/rest/v1/systems/1/bios/Settings')).toBe(false);
    expect(overlaid.resolve('/rest/v1/systems/1/bios/Settings').outcome).toBe('missed');
    expect(base.resolve('/redfish').value).toEqual({ v1: '/redfish/v1/' });
    expect(base.endpointCount).toBe(3);
  });

  it('exposes documents only when they are records', () => {
    expect(base.document('/redfish')).toEqual({ v1: '/redfish/v1/' });
    expect(base.document('/redfish/v1/Chassis')).toBeUndefined();
  });
});

describe('Transcript.load', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-load-'));

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('loads a well-formed transcript file from disk', async () => {
    const file = path.join(root, 'well-formed.json');
    fs.writeFileSync(file, JSON.stringify({ '/redfish': { v1: '/redfish/v1/' } }));

    const loaded = await Transcript.load(file);

    expect(loaded.resolve('/redfish')).toEqual({ value: { v1: '/redfish/v1/' }, outcome: 'exact' });
  });

  it('surfaces the JSON syntax error for a malformed transcript file', async () => {
    const file = path.join(root, 'malformed-syntax.json');
    fs.writeFileSync(file, '{ "/redfish": ');

    await expect(Transcript.load(file)).rejects.toThrow(SyntaxError);
  });

  it('rejects a transcript file whose top level is not an endpoint map', async () => {
    const file = path.join(root, 'wrong-shape.json');
    fs.writeFileSync(file, JSON.stringify(['/redfish']));

    await expect(Transcript.load(file)).rejects.toThrow();
  });
});

describe('ReplaySession', () => {
  it('separates queried endpoints from misses and downgrades', () => {
    const session = new ReplaySession();

    session.record('/a', 'exact');
    session.record('/b', 'downgraded');
    session.record('/c', 'missed');
    session.recordWrite({ method: 'PATCH', endpoint: '/a', payload: { x: 1 } });

    expect(session.queried).toEqual(['/a', '/b', '/c']);
    expect(session.downgraded).toEqual(['/b']);
    expect(session.missed).toEqual(['/c']);
    expect(session.writes).toEqual([{ method: 'PATCH', endpoint: '/a', payload: { x: 1 } }]);
  });
});
