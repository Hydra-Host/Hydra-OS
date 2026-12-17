import { SAGA_STEP_MANIFEST, type SagaStepManifestEntry, type StepManifestSagaName } from '@repo/utils';
import { describe, expect, it } from 'vitest';

import type { SagaDef } from '../saga.types';

import { COMMISSION_SAGA, DEPROVISION_SAGA, PROVISION_SAGA } from './builtin-sagas.fixture';

function zctrlRows(sagaName: StepManifestSagaName): { name: string; operation: string }[] {
  const entries: readonly SagaStepManifestEntry[] = SAGA_STEP_MANIFEST[sagaName];
  return entries.filter((entry) => entry.origin === 'bridge').map(({ name, operation }) => ({ name, operation }));
}

describe('SAGA_STEP_MANIFEST', () => {
  it.each<[StepManifestSagaName, SagaDef]>([
    ['commission', COMMISSION_SAGA],
    ['provision', PROVISION_SAGA],
    ['deprovision', DEPROVISION_SAGA],
  ])('matches the %s saga step order and operations', (sagaName, saga) => {
    expect(saga.name).toBe(sagaName);
    expect(saga.steps.map(({ name, operation }) => ({ name, operation }))).toEqual(zctrlRows(sagaName));
  });
});
