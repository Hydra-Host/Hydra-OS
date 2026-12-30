// Proves the hub VRF form flags an invalid route distinguisher inline while still allowing it blank.
import { describe, expect, it } from 'vitest';
import { emptyVrfForm, vrfEditFormSchema, vrfFormSchema } from '../vrf-form';

describe('vrfFormSchema rd', () => {
  it.each(['', '65000:1', '192.0.2.1:1'])('accepts %j', (rd) => {
    expect(vrfFormSchema.safeParse({ ...emptyVrfForm, name: 'tenant', rd }).success).toBe(true);
  });

  it.each(['zzz:1', 'not-a-real-rd', '4294967296:1'])('reports %j on the rd field', (rd) => {
    const result = vrfFormSchema.safeParse({ ...emptyVrfForm, name: 'tenant', rd });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([['rd']]);
  });
});

describe('vrfEditFormSchema rd', () => {
  it('saves a vrf whose stored rd predates validation when rd is left unchanged', () => {
    const schema = vrfEditFormSchema({ name: 'tenant', description: null, rd: '70000:70000' });
    expect(schema.safeParse({ ...emptyVrfForm, name: 'tenant', rd: '70000:70000' }).success).toBe(true);
  });

  it('reports a newly typed invalid rd', () => {
    const schema = vrfEditFormSchema({ name: 'tenant', description: null, rd: '70000:70000' });
    expect(schema.safeParse({ ...emptyVrfForm, name: 'tenant', rd: 'zzz:1' }).success).toBe(false);
  });
});
