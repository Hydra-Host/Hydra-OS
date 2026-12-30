import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { managedTagsForSlot, SIM_DOMAIN_NAMESPACES } from '../managed-tag';

const SIM = join(__dirname, '..', '..', '..', '..', 'local-sim', 'scripts', 'local');
const HOST_NAMES_PY = readFileSync(join(SIM, 'host_names.py'), 'utf8');
const FLEET_PY = join(SIM, 'fleet.py');

function pythonConstant(name: string): string {
  const match = HOST_NAMES_PY.match(new RegExp(`^${name} = "([^"]*)"$`, 'm'));
  if (!match) throw new Error(`${name} not found in host_names.py`);
  return match[1];
}

function pythonSlotName(base: string, slot: number): string {
  if (!HOST_NAMES_PY.includes('return base if slot == 0 else f"{base}-s{slot}"')) {
    throw new Error('unrecognised slot_name in host_names.py');
  }
  return slot === 0 ? base : `${base}-s${slot}`;
}

describe('managed tag parity with the python simulator engine', () => {
  it('returns the same current and legacy tags as host_names.py for every slot', () => {
    for (const slot of [0, 1, 2, 3, 9, 17, 46]) {
      expect(managedTagsForSlot(slot)).toEqual([
        pythonSlotName(pythonConstant('MANAGED_TAG'), slot),
        pythonSlotName(pythonConstant('LEGACY_MANAGED_TAG'), slot),
      ]);
    }
  });

  it('reads the same current and legacy namespaces as host_names.py', () => {
    expect(SIM_DOMAIN_NAMESPACES).toEqual([pythonConstant('DOMAIN_NS'), pythonConstant('LEGACY_DOMAIN_NS')]);
  });

  it('keeps the unsuffixed tag on slot 0 and a distinct suffix elsewhere', () => {
    expect(managedTagsForSlot(0)[0]).toBe('hydraos-local');
    expect(managedTagsForSlot(1)[0]).toBe('hydraos-local-s1');
  });

  it('matches the angle-bracket framing fleet.py disambiguates sibling slots with', () => {
    expect(readFileSync(FLEET_PY, 'utf8')).toContain('f">{tag}<"');
  });
});
