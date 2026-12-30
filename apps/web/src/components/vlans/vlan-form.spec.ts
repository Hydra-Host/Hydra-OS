import { UpdateVlanRequestSchema } from '@repo/api-client';
import { describe, expect, it } from 'vitest';
import { vlanEditRequestBody, vlanFormSchema, vlanFormSchemaFor, type VlanFormData } from './vlan-form';

const BASE: VlanFormData = {
  name: 'edge',
  vid: 100,
  status: 'ACTIVE',
  role: '',
  description: '',
  vrfId: '',
  zoneId: '',
  vlanGroupId: '',
  tagServers: true,
  tagBridges: true,
};

function withDescription(description: string): VlanFormData {
  return {
    name: BASE.name,
    vid: BASE.vid,
    status: BASE.status,
    role: BASE.role,
    description,
    vrfId: BASE.vrfId,
    zoneId: BASE.zoneId,
    vlanGroupId: BASE.vlanGroupId,
    tagServers: BASE.tagServers,
    tagBridges: BASE.tagBridges,
  };
}

describe('vlan form description', () => {
  it('rejects a marker, trims a plain description, and keeps a stored legacy value', () => {
    expect(vlanFormSchema.safeParse(withDescription('<img src=x>')).success).toBe(false);
    expect(vlanFormSchema.parse(withDescription('  edge vlan  ')).description).toBe('edge vlan');
    expect(
      vlanFormSchemaFor({ name: 'edge', description: 'rack 3/row' }).safeParse(withDescription('rack 3/row')).success,
    ).toBe(true);
    expect(
      vlanFormSchemaFor({ name: 'edge', description: 'rack 3/row' }).safeParse(withDescription('rack 3/row <x>'))
        .success,
    ).toBe(false);
  });

  it('omits an unchanged description and sends a changed one', () => {
    const stored = 'rack 3/row';
    const unchanged = vlanEditRequestBody(withDescription(stored), { name: BASE.name, description: stored });
    expect(unchanged).not.toHaveProperty('description');
    expect(UpdateVlanRequestSchema.safeParse(unchanged).success).toBe(true);

    const changed = vlanEditRequestBody(withDescription('customer traffic'), { name: BASE.name, description: stored });
    expect(changed.description).toBe('customer traffic');
    expect(UpdateVlanRequestSchema.safeParse(changed).success).toBe(true);

    expect(vlanEditRequestBody(BASE, { name: BASE.name, description: stored })).toHaveProperty('description', null);
    expect(vlanEditRequestBody(BASE, { name: BASE.name, description: null })).not.toHaveProperty('description');
  });

  it('does not resend a legacy description after a whitespace-only edit', () => {
    const stored = 'rack 3/row';
    for (const edited of [`${stored} `, `  ${stored}`, `${stored}\n`]) {
      const parsed = vlanFormSchemaFor({ name: BASE.name, description: stored }).parse(withDescription(edited));
      const body = vlanEditRequestBody(parsed, { name: BASE.name, description: stored });
      expect(body).not.toHaveProperty('description');
      expect(UpdateVlanRequestSchema.safeParse(body).success).toBe(true);
    }
    expect(
      vlanEditRequestBody(withDescription(stored), { name: BASE.name, description: `  ${stored}  ` }),
    ).not.toHaveProperty('description');
  });
});

function withName(name: string): VlanFormData {
  return { ...BASE, name };
}

describe('vlan form name', () => {
  it('rejects a marker or direction control in a new name and trims a plain one', () => {
    expect(vlanFormSchema.safeParse(withName('<b>x</b>')).success).toBe(false);
    expect(vlanFormSchema.safeParse(withName('edge/1')).success).toBe(false);
    expect(vlanFormSchema.safeParse(withName('edge\u2066')).success).toBe(false);
    expect(vlanFormSchema.parse(withName('  edge 1  ')).name).toBe('edge 1');
  });

  it('keeps an unchanged stored name and still rejects a changed one', () => {
    const stored = { name: 'edge/1', description: null };
    expect(vlanFormSchemaFor(stored).safeParse(withName('edge/1')).success).toBe(true);
    expect(vlanFormSchemaFor(stored).safeParse(withName('edge/2')).success).toBe(false);
  });

  it('omits an unchanged name from the update body and sends a changed one', () => {
    const stored = { name: 'edge/1', description: null };
    const unchanged = vlanEditRequestBody(withName('edge/1'), stored);
    expect(unchanged).not.toHaveProperty('name');
    expect(UpdateVlanRequestSchema.safeParse(unchanged).success).toBe(true);

    const changed = vlanEditRequestBody(withName('edge-2'), stored);
    expect(changed.name).toBe('edge-2');
    expect(UpdateVlanRequestSchema.safeParse(changed).success).toBe(true);
  });

  it('does not resend a legacy name after a whitespace-only edit', () => {
    const stored = { name: 'edge/1', description: null };
    const body = vlanEditRequestBody(vlanFormSchemaFor(stored).parse(withName('  edge/1 ')), stored);
    expect(body).not.toHaveProperty('name');
    expect(UpdateVlanRequestSchema.safeParse(body).success).toBe(true);
  });
});
