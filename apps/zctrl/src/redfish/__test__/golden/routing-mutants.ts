import type { JsonRecord } from '../../vendor/base/base.js';
import { expectationFor } from '../corpus/expectations.js';
import type { Transcript } from '../corpus/transcript.js';

export interface RoutingMutant {
  readonly id: string;
  readonly sample: string;
  readonly mutate: (transcript: Transcript) => Transcript;
  readonly profile: string;
}

function withDocument(transcript: Transcript, endpoint: string, change: (document: JsonRecord) => JsonRecord): Transcript {
  return transcript.override({ [endpoint]: change(transcript.document(endpoint) ?? {}) });
}

function withoutVendor(document: JsonRecord): JsonRecord {
  const { Vendor: _vendor, ...rest } = document;
  return rest;
}

const SR680A = expectationFor('lenovo', 'xcc3', 'sr680a');
const R760XA = expectationFor('dell', 'idrac9', 'r760xa');
const CAI_845A = expectationFor('cisco', 'cbmc', 'cai-845a-m8');

export const ROUTING_MUTANTS: readonly RoutingMutant[] = [
  {
    id: 'lenovo-model-v4',
    sample: 'lenovo/xcc3/sr680a',
    mutate: (transcript) =>
      withDocument(transcript, SR680A.systemEndpoint, (document) => ({ ...document, Model: 'ThinkSystem SR680a V4' })),
    profile: 'DefaultVendorProfile',
  },
  {
    id: 'lenovo-model-without-v',
    sample: 'lenovo/xcc3/sr680a',
    mutate: (transcript) =>
      withDocument(transcript, SR680A.systemEndpoint, (document) => ({ ...document, Model: 'ThinkSystem SR680a' })),
    profile: 'DefaultVendorProfile',
  },
  {
    id: 'dell-manager-17g',
    sample: 'dell/idrac9/r760xa',
    mutate: (transcript) =>
      withDocument(transcript, R760XA.managerEndpoint, (document) => ({ ...document, Model: '17G Monolithic' })),
    profile: 'DefaultVendorProfile',
  },
  {
    id: 'cisco-root-without-vendor',
    sample: 'cisco/cbmc/cai-845a-m8',
    mutate: (transcript) => withDocument(transcript, CAI_845A.redfishEndpoint, withoutVendor),
    profile: 'AmiVendorProfile',
  },
];
