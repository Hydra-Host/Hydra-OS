import { describe, expect, it } from 'vitest';

import { PDU_PROFILES, classifyPduVendor, type SnmpTableField } from '../pdu-snmp-profiles';

function field(vendor: string, tableName: string, fieldName: string): SnmpTableField {
  const table = PDU_PROFILES[vendor].tables.find((t) => t.name === tableName);
  if (!table) throw new Error(`table not found: ${tableName}`);
  const found = table.fields.find((f) => f.name === fieldName);
  if (!found) throw new Error(`field not found: ${fieldName}`);
  return found;
}

describe('classifyPduVendor', () => {
  it('vertiv by device_type slug', () => {
    expect(
      classifyPduVendor({
        device_type: { slug: 'vertiv-geist-imd-5m', manufacturer: { slug: 'vertiv' } },
      }),
    ).toBe('vertiv-geist');
  });

  it('geist keyword in model', () => {
    expect(classifyPduVendor({ device_type: { model: 'Geist IMD' } })).toBe('vertiv-geist');
  });

  it('apc by manufacturer name', () => {
    expect(
      classifyPduVendor({
        device_type: { manufacturer: { name: 'APC by Schneider Electric' } },
      }),
    ).toBe('apc');
  });

  it('enconnex by slug', () => {
    expect(classifyPduVendor({ device_type: { slug: 'enconnex-cabinet-pdu' } })).toBe('enconnex');
  });

  it('unknown vendor is null', () => {
    expect(classifyPduVendor({ device_type: { slug: 'poweredge-r760' } })).toBeNull();
  });

  it('no data is null', () => {
    expect(classifyPduVendor(null)).toBeNull();
    expect(classifyPduVendor({})).toBeNull();
  });
});

describe('Vertiv-Geist profile', () => {
  it('registered with expected sysobjectid prefix', () => {
    expect('vertiv-geist' in PDU_PROFILES).toBe(true);
    expect(PDU_PROFILES['vertiv-geist'].sysobjectid_prefix).toBe('1.3.6.1.4.1.21239.5');
  });

  it('exposes all expected tables', () => {
    const tableNames = new Set(PDU_PROFILES['vertiv-geist'].tables.map((t) => t.name));
    for (const expected of [
      'pdu_phase',
      'pdu_branch',
      'pdu_line',
      'pdu_outlet',
      'pdu_outlet_switch',
      'pdu_temp',
      'pdu_thd',
    ]) {
      expect(tableNames.has(expected)).toBe(true);
    }
  });

  it('phase voltage OID has divide-by-10 scaling', () => {
    const voltage = field('vertiv-geist', 'pdu_phase', 'voltage_volts');
    expect(voltage.oid).toBe('1.3.6.1.4.1.21239.5.2.3.2.1.4');
    expect(voltage.conversion).toBe('float(1)');
    expect(voltage.is_tag).toBeFalsy();
  });

  it('every table tags its row by the exporter dimension, not a generic name', () => {
    const dimensionByTable: Record<string, string> = {
      pdu_phase: 'phase',
      pdu_branch: 'branch',
      pdu_line: 'line',
      pdu_outlet: 'outlet',
      pdu_outlet_switch: 'outlet',
      pdu_temp: 'sensor',
      pdu_thd: 'sensor',
    };
    for (const table of PDU_PROFILES['vertiv-geist'].tables) {
      const tagFields = table.fields.filter((f) => f.is_tag);
      expect(tagFields.length).toBe(1);
      expect(tagFields[0].name).toBe(dimensionByTable[table.name]);
      expect(tagFields[0].oid.endsWith('.2')).toBe(true);
    }
  });

  it('emits the manufacturer as the vendor label, not the profile key', () => {
    expect(PDU_PROFILES['vertiv-geist'].vendor).toBe('vertiv');
  });

  it('phase current uses float(2)', () => {
    expect(field('vertiv-geist', 'pdu_phase', 'current_amps').conversion).toBe('float(2)');
  });
});

describe('eaton classification', () => {
  it('classifies eaton to its own profile, not enconnex', () => {
    expect(classifyPduVendor({ device_type: { manufacturer: { name: 'Eaton' } } })).toBe('eaton');
  });

  it('walks the eaton enterprise tree', () => {
    expect(PDU_PROFILES['eaton'].sysobjectid_prefix.startsWith('1.3.6.1.4.1.534')).toBe(true);
  });

  it('divides milli-units by 1000', () => {
    expect(field('eaton', 'pdu_phase', 'current_amps').conversion).toBe('float(3)');
    expect(field('eaton', 'pdu_phase', 'voltage_volts').conversion).toBe('float(3)');
  });

  it('reads row names from descriptor columns, never the index', () => {
    for (const table of PDU_PROFILES['eaton'].tables) {
      expect(table.row_label).toBeUndefined();
      expect(table.fields.filter((f) => f.is_tag).length).toBe(1);
    }
  });
});

describe('APC profile', () => {
  it('registered with expected tables', () => {
    const names = PDU_PROFILES['apc'].tables.map((t) => t.name);
    expect(names).toEqual(['pdu_inlet', 'pdu_phase', 'pdu_branch', 'pdu_sensor']);
  });

  it('reads phase and bank rows from rPDU2 with the module and number that name the row', () => {
    for (const [table, noun, base] of [
      ['pdu_phase', 'Phase', '1.3.6.1.4.1.318.1.1.26.6.3.1'],
      ['pdu_branch', 'Bank', '1.3.6.1.4.1.318.1.1.26.8.3.1'],
    ] as const) {
      const spec = PDU_PROFILES['apc'].tables.find((t) => t.name === table);
      expect(spec?.unit_row).toBe(noun);
      expect(field('apc', table, 'module')).toMatchObject({ oid: `${base}.2`, is_tag: true });
      expect(field('apc', table, 'number')).toMatchObject({ oid: `${base}.3`, is_tag: true });
      expect(field('apc', table, 'current_max_amps')).toMatchObject({ conversion: 'float(1)' });
    }
    expect(
      PDU_PROFILES['apc'].tables.flatMap((t) =>
        t.fields.filter((f) => f.drop_when_negative === true).map((f) => f.name),
      ),
    ).toEqual(['voltage_volts', 'power_watts', 'power_va', 'power_factor_percent']);
    expect(field('apc', 'pdu_phase', 'current_max_amps').oid).toBe('1.3.6.1.4.1.318.1.1.26.6.3.1.10');
    expect(field('apc', 'pdu_branch', 'current_max_amps').oid).toBe('1.3.6.1.4.1.318.1.1.26.8.3.1.6');
  });

  it('phase current divides by 10', () => {
    expect(field('apc', 'pdu_phase', 'current_amps').conversion).toBe('float(1)');
  });

  it('power fields multiply by 10 via float(-1)', () => {
    expect(field('apc', 'pdu_phase', 'power_watts').conversion).toBe('float(-1)');
    expect(field('apc', 'pdu_phase', 'power_va').conversion).toBe('float(-1)');
    expect(field('apc', 'pdu_inlet', 'power_watts').conversion).toBe('float(-1)');
    expect(field('apc', 'pdu_inlet', 'power_va').conversion).toBe('float(-1)');
  });
});

describe('Enconnex profile', () => {
  it('registered with expected tables', () => {
    const names = new Set(PDU_PROFILES['enconnex'].tables.map((t) => t.name));
    for (const expected of ['pdu_inlet', 'pdu_phase', 'pdu_outlet']) {
      expect(names.has(expected)).toBe(true);
    }
  });

  it('phase scaling', () => {
    expect(field('enconnex', 'pdu_phase', 'voltage_volts').conversion).toBe('float(1)');
    expect(field('enconnex', 'pdu_phase', 'current_amps').conversion).toBe('float(2)');
  });

  it('only division/none conversions — no multiply', () => {
    const ok = new Set([null, undefined, 'float(1)', 'float(2)']);
    for (const table of PDU_PROFILES['enconnex'].tables) {
      for (const f of table.fields) {
        expect(ok.has(f.conversion ?? null) || ok.has(f.conversion ?? undefined)).toBe(true);
      }
    }
  });
});

describe('BayTech profile', () => {
  it('is picked by manufacturer and reads tenths for current, voltage and temperature and kWh for energy', () => {
    expect(classifyPduVendor({ device_type: { manufacturer: { name: 'BayTech' } } })).toBe('baytech');
    expect(classifyPduVendor({ device_type: { manufacturer: { name: 'Bay Technical Associates' } } })).toBe('baytech');
    expect(new Set(PDU_PROFILES['baytech'].tables.map((t) => t.name))).toEqual(
      new Set(['pdu_phase', 'pdu_branch', 'pdu_outlet']),
    );
    expect(field('baytech', 'pdu_branch', 'current_amps').conversion).toBe('float(1)');
    expect(field('baytech', 'pdu_branch', 'voltage_volts').conversion).toBe('float(1)');
    expect(field('baytech', 'pdu_branch', 'power_watts').conversion).toBeUndefined();
    expect(field('baytech', 'pdu_outlet', 'energy_wh').conversion).toBe('float(-3)');
    expect(PDU_PROFILES['baytech'].fields.find((f) => f.name === 'temperature_celsius')?.conversion).toBe('float(1)');
  });
});

describe('profile consistency', () => {
  it('every detect oid sits under its own profile prefix and under no other, so an answer names one vendor', () => {
    const profiles = Object.values(PDU_PROFILES);
    const detectable = profiles.filter((profile) => profile.detect_oid !== undefined);
    expect(detectable.length).toBeGreaterThan(0);
    for (const profile of detectable) {
      const owners = profiles.filter((other) => `${profile.detect_oid}.`.startsWith(`${other.sysobjectid_prefix}.`));
      expect(owners).toEqual([profile]);
    }
  });

  it('every profile names a detect oid, so a stock net-snmp agent is identifiable, except the ones with none verified', () => {
    const undetectable = Object.entries(PDU_PROFILES).filter(([, profile]) => profile.detect_oid === undefined);
    expect(undetectable.map(([key]) => key)).toEqual(['enconnex']);
  });

  it('no profile prefix sits under another, so a probed sysObjectID matches one profile whatever the lookup order', () => {
    const profiles = Object.values(PDU_PROFILES);
    for (const profile of profiles) {
      const owners = profiles.filter((other) =>
        `${profile.sysobjectid_prefix}.`.startsWith(`${other.sysobjectid_prefix}.`),
      );
      expect(owners).toEqual([profile]);
    }
  });

  it('every classified vendor has a registered profile', () => {
    for (const data of [
      { device_type: { slug: 'vertiv-geist-imd' } },
      { device_type: { manufacturer: { slug: 'apc' } } },
      { device_type: { slug: 'enconnex-pdu' } },
      { device_type: { manufacturer: { name: 'Eaton' } } },
      { device_type: { manufacturer: { name: 'BayTech' } } },
    ]) {
      const key = classifyPduVendor(data);
      expect(key).not.toBeNull();
      expect(key! in PDU_PROFILES).toBe(true);
    }
  });

  it('every OID is dotted numeric with no trailing index placeholder', () => {
    const numericParts = (oid: string) => oid.split('.').every((p) => /^\d+$/.test(p));
    for (const profile of Object.values(PDU_PROFILES)) {
      for (const f of profile.fields) expect(numericParts(f.oid)).toBe(true);
      for (const table of profile.tables) {
        for (const tf of table.fields) expect(numericParts(tf.oid)).toBe(true);
      }
    }
  });
});
