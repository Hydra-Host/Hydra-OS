import { describe, expect, it } from 'vitest';

import {
  type BiosWriteOutcome,
  type BiosWriteTarget,
  legacyBiosResult,
  refusedWrite,
  type SettingOutcomeCodec,
  toSettingOutcome,
} from '../write-outcome.js';

const TARGET: BiosWriteTarget = { key: 'ProcessorVmxEnable', resolvedKey: 'ProcessorVmxEnable', parentKey: null };

const CODEC: SettingOutcomeCodec = {
  decode: (raw) => (raw === 'Enabled' ? 'enabled' : raw === 'Disabled' ? 'disabled' : null),
  condition: (failure, messageIds) => `${failure.kind}:${messageIds.join(',')}`,
};

const OUTCOMES: readonly (readonly [string, BiosWriteOutcome, boolean | null])[] = [
  ['refused readOnly', refusedWrite(TARGET, 'readOnly', false), true],
  ['refused dependent', refusedWrite(TARGET, 'dependent', true, ['Base.1.8.PropertyNotWritable']), true],
  ['refused valueRejected', refusedWrite(TARGET, 'valueRejected', false), null],
  ['refused notWritable', refusedWrite(TARGET, 'notWritable', false), null],
  ['refused jobQueueBusy', refusedWrite(TARGET, 'jobQueueBusy', false), null],
  ['absent', { ...TARGET, status: 'absent', patchIssued: false }, null],
  ['ambiguous', { ...TARGET, status: 'ambiguous', patchIssued: false }, null],
  ['alreadySet', { ...TARGET, status: 'alreadySet', patchIssued: false, current: 'Enabled' }, true],
  [
    'alreadyPending',
    { ...TARGET, status: 'alreadyPending', patchIssued: false, current: 'Disabled', pending: 'Enabled' },
    true,
  ],
  [
    'written pendingReset',
    {
      ...TARGET,
      status: 'written',
      patchIssued: true,
      before: 'Disabled',
      written: 'Enabled',
      settle: 'pendingReset',
      messageIds: [],
    },
    true,
  ],
  [
    'failed',
    {
      ...TARGET,
      status: 'failed',
      patchIssued: true,
      failure: { kind: 'httpStatus', status: 400 },
      messageIds: ['Base.1.8.PropertyValueNotInList'],
    },
    null,
  ],
];

describe('legacyBiosResult', () => {
  it.each(OUTCOMES)('keeps the setBiosParam result for %s', (_name, outcome, legacy) => {
    expect(legacyBiosResult(outcome)).toBe(legacy);
  });
});

describe('toSettingOutcome', () => {
  it('maps every write status to a setting outcome', () => {
    expect(OUTCOMES.map(([, outcome]) => toSettingOutcome('cpuVirtualization', outcome, CODEC))).toEqual([
      { status: 'refused', id: 'cpuVirtualization', reason: 'readOnly', message_ids: [] },
      {
        status: 'refused',
        id: 'cpuVirtualization',
        reason: 'dependent',
        message_ids: ['Base.1.8.PropertyNotWritable'],
      },
      { status: 'refused', id: 'cpuVirtualization', reason: 'valueRejected', message_ids: [] },
      { status: 'refused', id: 'cpuVirtualization', reason: 'notWritable', message_ids: [] },
      { status: 'refused', id: 'cpuVirtualization', reason: 'jobQueueBusy', message_ids: [] },
      { status: 'unresolved', id: 'cpuVirtualization', reason: 'absent' },
      { status: 'unresolved', id: 'cpuVirtualization', reason: 'ambiguous' },
      { status: 'satisfied', id: 'cpuVirtualization', observed: 'enabled' },
      { status: 'pending', id: 'cpuVirtualization', before: 'disabled', pending: 'enabled' },
      { status: 'pending', id: 'cpuVirtualization', before: 'disabled', pending: 'enabled' },
      { status: 'failed', id: 'cpuVirtualization', bmc_condition: 'httpStatus:Base.1.8.PropertyValueNotInList' },
    ]);
  });

  it('maps a live write to applied and unverified, because no read confirmed it', () => {
    const outcome: BiosWriteOutcome = {
      ...TARGET,
      status: 'written',
      patchIssued: true,
      before: 'Disabled',
      written: 'Enabled',
      settle: 'live',
      messageIds: [],
    };
    expect(toSettingOutcome('cpuVirtualization', outcome, CODEC)).toEqual({
      status: 'applied',
      id: 'cpuVirtualization',
      before: 'disabled',
      observed: null,
      verified: false,
    });
  });

  it('reports a value the codec cannot decode as unresolved valueNotMapped', () => {
    expect(
      toSettingOutcome('cpuVirtualization', { ...TARGET, status: 'alreadySet', patchIssued: false, current: 7 }, CODEC),
    ).toEqual({ status: 'unresolved', id: 'cpuVirtualization', reason: 'valueNotMapped' });
    expect(
      toSettingOutcome(
        'cpuVirtualization',
        { ...TARGET, status: 'alreadyPending', patchIssued: false, current: 'Disabled', pending: 'Auto' },
        CODEC,
      ),
    ).toEqual({ status: 'unresolved', id: 'cpuVirtualization', reason: 'valueNotMapped' });
  });

  it('passes the transport failure and its message ids to the condition', () => {
    const outcome: BiosWriteOutcome = {
      ...TARGET,
      status: 'failed',
      patchIssued: true,
      failure: { kind: 'unreachable', cause: 'timeout' },
      messageIds: [],
    };
    expect(toSettingOutcome('cpuVirtualization', outcome, CODEC)).toEqual({
      status: 'failed',
      id: 'cpuVirtualization',
      bmc_condition: 'unreachable:',
    });
  });
});
