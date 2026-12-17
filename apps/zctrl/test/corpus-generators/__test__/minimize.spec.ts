import { describe, expect, it } from 'vitest';

import type { FixtureProvenance } from '../../../src/redfish/__test__/corpus/corpus-document';
import { Transcript } from '../../../src/redfish/__test__/corpus/transcript';
import { keptEndpoints, pruneRegistry, renderFixtureIndex } from '../minimize';

describe('keptEndpoints', () => {
  const transcript = Transcript.parse({
    '/redfish/v1/Systems/1': {},
    '/redfish/v1/Jobs?$expand=*($levels=1)': { Members: [] },
    '/redfish/v1/Systems/1/EthernetInterfaces': { Members: [] },
    '/redfish/v1/Managers/1/NetworkProtocol': { IPMI: {} },
    '/redfish/v1/Chassis/1': {},
    '/redfish/v1/Systems/1#/Oem': {},
    '/registries/excluded.json': {},
  });

  it('keeps exact query documents, the bare form of a downgraded read and the allowlist, and drops the rest', () => {
    const kept = keptEndpoints(
      transcript,
      [
        '/redfish/v1/Systems/1',
        '/redfish/v1/Jobs?$expand=*($levels=1)',
        '/redfish/v1/Systems/1/EthernetInterfaces?$expand=*($levels=1)',
        '/redfish/v1/Managers/1/NetworkProtocol',
        '/redfish/v1/Systems/1#/Oem',
        '/missing',
        '/registries/excluded.json',
      ],
      { allowlist: ['/redfish/v1/Chassis/1'], excluded: ['/registries/excluded.json'] },
    );

    expect(kept).toEqual([
      '/redfish/v1/Chassis/1',
      '/redfish/v1/Jobs?$expand=*($levels=1)',
      '/redfish/v1/Systems/1',
      '/redfish/v1/Systems/1/EthernetInterfaces',
    ]);
  });
});

describe('pruneRegistry', () => {
  it('keeps requested names, prefix siblings, Supermicro TEE names and the Dependencies closure', () => {
    const dependency = {
      DependencyFor: 'ProcVirtualization',
      Type: 'Map',
      Dependency: { MapFrom: [{ MapFromAttribute: 'MemOpMode' }], MapToAttribute: 'ProcVirtualization' },
    };
    const result = pruneRegistry(
      {
        Id: 'BiosAttributeRegistry',
        RegistryEntries: {
          Attributes: [
            {
              AttributeName: 'ProcVirtualization',
              DisplayName: 'Virtualization Technology',
              Type: 'Enumeration',
              Value: [{ ValueName: 'Enabled' }],
              HelpText: 'long text',
              MenuPath: './Proc',
              ReadOnly: false,
              ResetRequired: true,
            },
            { AttributeName: 'ProcVirtualizationExtra', Type: 'String', HelpText: 'x' },
            { AttributeName: 'SMCFKItem125', DisplayName: 'Memory Encryption (TME)', Type: 'Enumeration', Hidden: false },
            { AttributeName: 'TME_MT_TDXKeySplit_F31D', Type: 'Integer' },
            { AttributeName: 'MemOpMode', Type: 'Enumeration', ReadOnly: true },
            { AttributeName: 'Unrelated', Type: 'Enumeration' },
          ],
          Dependencies: [
            dependency,
            {
              DependencyFor: 'Unrelated',
              Type: 'Map',
              Dependency: { MapFrom: [{ MapFromAttribute: 'Unrelated' }], MapToAttribute: 'Unrelated' },
            },
          ],
          Menus: [{ MenuName: 'Proc' }],
        },
      },
      new Set(['ProcVirtualization']),
    );

    expect(result.pruned).toBe(1);
    expect(result.body).toEqual({
      Id: 'BiosAttributeRegistry',
      RegistryEntries: {
        Attributes: [
          {
            AttributeName: 'ProcVirtualization',
            DisplayName: 'Virtualization Technology',
            Type: 'Enumeration',
            Value: [{ ValueName: 'Enabled' }],
            ReadOnly: false,
            ResetRequired: true,
          },
          { AttributeName: 'ProcVirtualizationExtra', Type: 'String' },
          { AttributeName: 'SMCFKItem125', DisplayName: 'Memory Encryption (TME)', Type: 'Enumeration', Hidden: false },
          { AttributeName: 'TME_MT_TDXKeySplit_F31D', Type: 'Integer' },
          { AttributeName: 'MemOpMode', Type: 'Enumeration', ReadOnly: true },
        ],
        Dependencies: [dependency],
      },
    });
  });

  it('keeps every Dependency row of a registry whose Dependencies name none of its own attributes', () => {
    const row = {
      DependencyFor: 'TME_MT',
      Type: 'Map',
      Dependency: { MapFrom: [{ MapFromAttribute: 'TME' }], MapToAttribute: 'TME_MT' },
    };
    const result = pruneRegistry(
      {
        RegistryEntries: {
          Attributes: [
            { AttributeName: 'SMCFKItem125', DisplayName: 'Memory Encryption (TME)' },
            { AttributeName: 'SMCFKItem900' },
          ],
          Dependencies: [row],
        },
      },
      new Set(),
    );

    expect(result.pruned).toBe(1);
    expect(result.body).toEqual({
      RegistryEntries: {
        Attributes: [{ AttributeName: 'SMCFKItem125', DisplayName: 'Memory Encryption (TME)' }],
        Dependencies: [row],
      },
    });
  });
});

describe('renderFixtureIndex', () => {
  it('writes the pins sorted by name behind a typed export', () => {
    const provenance: FixtureProvenance = {
      sample: 'v/c/m',
      model: 'M',
      biosVersion: '1',
      bmcVersion: '2',
      redfishVersion: '1.0.0',
      captureDate: 'unknown',
      bytesBefore: 10,
      bytesAfter: 5,
      documentsBefore: 3,
      documentsAfter: 2,
      prunedRegistryEntries: 0,
      discovery: { registry: 0, displayNameToAttr: 0 },
    };
    const text = renderFixtureIndex([
      { name: 'b/m__bios-1__bmc-2', sha256: 'b'.repeat(64), minVectors: { documents: 2 }, provenance },
      { name: 'a/m__bios-1__bmc-2', sha256: 'a'.repeat(64), minVectors: { documents: 2 }, provenance },
    ]);

    expect(text.startsWith("import type { FixturePin } from './corpus-document.js';\n\nexport const FIXTURE_PINS: readonly FixturePin[] = [\n")).toBe(true);
    expect(text.indexOf('a/m__bios-1__bmc-2')).toBeLessThan(text.indexOf('b/m__bios-1__bmc-2'));
    expect(text.endsWith('];\n')).toBe(true);
  });
});
