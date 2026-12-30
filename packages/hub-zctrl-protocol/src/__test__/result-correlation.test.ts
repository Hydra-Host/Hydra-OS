import { describe, expect, it } from 'vitest';

import {
  isUncorrelatedByDesign,
  type ResultExemptionInput,
  UNCORRELATED_RESULT_KINDS,
  UNCORRELATED_SAGA_NAMES,
} from '../result-correlation.js';
import { RESULT_JOB_NAME } from '../result-job-names.js';

describe('result job names', () => {
  it('pins the wire strings of the results inbox', () => {
    expect(Object.values(RESULT_JOB_NAME).sort()).toEqual(
      [
        'agent.session',
        'device.phone_home',
        'device_health',
        'discovery.complete',
        'job.completed',
        'job.result',
        'render.request',
        'secret.revealed',
      ].sort(),
    );
  });
});

describe('row-less result list', () => {
  it('pins the result kinds and saga names that have no job row', () => {
    expect([...UNCORRELATED_RESULT_KINDS]).toEqual(['device_health']);
    expect([...UNCORRELATED_SAGA_NAMES]).toEqual(['device_health_check', 'inventory_collection', 'secret_reveal']);
  });

  it.each<[ResultExemptionInput, boolean]>([
    [{ resultKind: 'device_health' }, true],
    [{ resultKind: 'job.completed', sagaName: 'secret_reveal' }, true],
    [{ resultKind: 'job.completed', sagaName: 'device_health_check' }, true],
    [{ resultKind: 'job.completed', sagaName: 'inventory_collection' }, true],
    [{ resultKind: 'job.result', sagaName: 'inventory_collection' }, true],
    [{ resultKind: 'job.completed', sagaName: 'reboot' }, false],
    [{ resultKind: 'job.result', sagaName: 'provision' }, false],
    [{ resultKind: 'discovery.complete', sagaName: 'inventory_collection' }, false],
    [{ resultKind: 'job.completed' }, false],
    [{ resultKind: 'job.completed', sagaName: null }, false],
  ])('isUncorrelatedByDesign(%j) is %s', (input, expected) => {
    expect(isUncorrelatedByDesign(input)).toBe(expected);
  });
});
