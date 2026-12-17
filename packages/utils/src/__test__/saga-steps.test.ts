import { describe, expect, it } from 'vitest';
import { SAGA_STEP_CATALOG, SAGA_STEP_MANIFEST } from '../saga-steps';

describe('SAGA_STEP_CATALOG', () => {
  it('flattens the manifest in phase order', () => {
    const phases = SAGA_STEP_CATALOG.map((step) => step.phase).filter((phase, i, all) => all.indexOf(phase) === i);
    expect(phases).toEqual(['commission', 'provision', 'deprovision']);
    expect(SAGA_STEP_CATALOG).toHaveLength(61);
  });

  it('lists no step that no saga runs', () => {
    expect(SAGA_STEP_CATALOG.map((step) => step.name)).not.toContain('tee_disable');
  });

  it('ends provision and deprovision with the qualify steps the hub appends', () => {
    expect(SAGA_STEP_MANIFEST.provision.at(-1)).toEqual({
      name: 'phone_home',
      operation: 'Wait for phone home',
      origin: 'hub',
    });
    expect(SAGA_STEP_MANIFEST.deprovision.at(-1)).toEqual({
      name: 'device_promotion',
      operation: 'Promote to marketplace',
      origin: 'hub',
    });
  });
});
