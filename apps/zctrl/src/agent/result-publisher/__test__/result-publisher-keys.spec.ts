import { describe, expect, it } from 'vitest';

import { loadCorpus } from '../../../__test__/load-corpus.js';
import {
  DISPATCH_META_KEY_SUFFIX,
  dispatchMetaKey,
  joinZoneKey,
  PARTIAL_KEY_SUFFIX,
  partialKey,
  PROGRESS_KEY_SUFFIX,
  progressKey,
  RESULT_CHANNEL_SUFFIX,
  RESULT_KEY_SUFFIX,
  resultChannel,
  resultKey,
} from '../result-publisher.keys';

type WorkIdKeyType = 'result_key' | 'progress_key' | 'partial_key' | 'dispatch_meta_key';

type KeyVector =
  | { type: 'join'; name: string; args: { zone_prefix: string; suffix: string }; expected: string }
  | { type: WorkIdKeyType; name: string; args: { zone_prefix: string; work_id: string }; expected: string }
  | { type: 'result_channel'; name: string; args: { zone_prefix: string }; expected: string };

interface ResultPublisherKeysCorpus {
  version: string;
  suffixes: Record<string, string>;
  vectors: KeyVector[];
}

const corpus = loadCorpus<ResultPublisherKeysCorpus>({
  name: 'result-publisher-keys-v1',
  sha256: '9967945e9c92dd9a3affac6760a8917aa3dee22ee5f65b937479dee4416fcc27',
  minVectors: { vectors: 21 },
});

const WORK_ID_BUILDERS: Readonly<Record<WorkIdKeyType, (zonePrefix: string, workId: string) => string>> = {
  result_key: resultKey,
  progress_key: progressKey,
  partial_key: partialKey,
  dispatch_meta_key: dispatchMetaKey,
};

function build(v: KeyVector): string {
  switch (v.type) {
    case 'join':
      return joinZoneKey(v.args.zone_prefix, v.args.suffix);
    case 'result_channel':
      return resultChannel(v.args.zone_prefix);
    case 'result_key':
    case 'progress_key':
    case 'partial_key':
    case 'dispatch_meta_key':
      return WORK_ID_BUILDERS[v.type](v.args.zone_prefix, v.args.work_id);
    default: {
      const unhandled: never = v;
      throw new Error(`unknown key vector type: ${JSON.stringify(unhandled)}`);
    }
  }
}

describe('result-publisher-keys-v1 corpus', () => {
  it('corpus suffixes equal the exported suffix constants', () => {
    expect(corpus.suffixes).toEqual({
      RESULT_KEY_SUFFIX,
      PROGRESS_KEY_SUFFIX,
      PARTIAL_KEY_SUFFIX,
      DISPATCH_META_KEY_SUFFIX,
      RESULT_CHANNEL_SUFFIX,
    });
  });

  it('every key builder has at least one vector', () => {
    expect([...new Set(corpus.vectors.map((v) => v.type))].sort()).toEqual(
      ['dispatch_meta_key', 'join', 'partial_key', 'progress_key', 'result_channel', 'result_key'].sort(),
    );
  });

  it.each(corpus.vectors.map((v) => [v.name, v] as const))('%s', (_name, v) => {
    expect(build(v)).toBe(v.expected);
  });
});

describe('result-publisher key suffix literals', () => {
  it.each([
    ['RESULT_KEY_SUFFIX is work:result:', RESULT_KEY_SUFFIX, 'work:result:'],
    ['PROGRESS_KEY_SUFFIX is work:progress:', PROGRESS_KEY_SUFFIX, 'work:progress:'],
    ['PARTIAL_KEY_SUFFIX is work:partial:', PARTIAL_KEY_SUFFIX, 'work:partial:'],
    [
      'DISPATCH_META_KEY_SUFFIX is work:dispatch: because ReportResult ownership checks read this key',
      DISPATCH_META_KEY_SUFFIX,
      'work:dispatch:',
    ],
    ['RESULT_CHANNEL_SUFFIX is work:result:channel', RESULT_CHANNEL_SUFFIX, 'work:result:channel'],
  ])('%s', (_name, actual, literal) => {
    expect(actual).toBe(literal);
  });

  it('joinZoneKey with an empty prefix returns the bare suffix with no leading colon', () => {
    expect(joinZoneKey('', 'work:result:abc')).toBe('work:result:abc');
    expect(joinZoneKey('', '')).toBe('');
  });
});
