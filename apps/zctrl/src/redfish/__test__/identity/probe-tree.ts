import {
  computerSystemSchema,
  hostSystemPath,
  IDENTITY_RULES,
  linkPath,
  managerSchema,
  serviceRootSchema,
  systemLinkPath,
  systemsCollectionSchema,
  type IdentityDocuments,
  type RedfishIdentity,
} from '@repo/redfish-identity';
import { SERVICE_ROOT, type RedfishTree } from '@repo/redfish-identity/testing';

import { RedfishIdentityProbe, type IdentityProbeDeps } from '../../identity/identity-probe.js';
import type { RedfishRequester } from '../../transport/requester.js';
import { RedfishDevice } from '../../vendor/base/base.js';
import { RedfishBootHandler } from '../../vendor/base/boot.js';
import { endpointOf, transcriptRequester } from '../corpus/replay.js';
import { Transcript } from '../corpus/transcript.js';

export function isTestPlaceholder(value: string): boolean {
  return value.trim() === '' || /^none$/i.test(value.trim());
}

export const TEST_PROBE_DEPS: IdentityProbeDeps = {
  rules: (stack) => IDENTITY_RULES[stack],
  isPlaceholder: isTestPlaceholder,
};

export function transcriptDocuments(transcript: Transcript, rootPath: string = SERVICE_ROOT): IdentityDocuments {
  const read = (path: string | null): unknown => (path === null ? {} : (transcript.document(path) ?? {}));
  const serviceRoot = serviceRootSchema.parse(read(rootPath));
  const systems = systemsCollectionSchema.parse(read(linkPath(serviceRoot.Systems)));
  const system = computerSystemSchema.parse(read(hostSystemPath(systems.Members)));
  const manager = managerSchema.parse(read(systemLinkPath(system, 'ManagedBy')));
  return { serviceRoot, system, manager };
}

export type ProbedTree = {
  readonly identity: RedfishIdentity;
  readonly queried: string[];
  readonly missed: string[];
  readonly probe: RedfishIdentityProbe;
};

export async function probeTranscript(
  transcript: Transcript,
  rootPath: string | null = SERVICE_ROOT,
  answers: Readonly<Record<string, RedfishRequester>> = {},
): Promise<ProbedTree> {
  const { requester: replay, session } = transcriptRequester(transcript);
  const requester: RedfishRequester = (params) => (answers[endpointOf(params.url)] ?? replay)(params);
  const device = new RedfishDevice('identity-job', 'identity-device', '127.0.0.1', 'u', 'p');
  const handler = new RedfishBootHandler(device, 'identity-job', requester);
  const probe = new RedfishIdentityProbe(handler, rootPath, TEST_PROBE_DEPS);
  return { identity: await probe.resolve(), queried: session.queried, missed: session.missed, probe };
}

export function probeTree(
  tree: RedfishTree,
  rootPath: string | null = SERVICE_ROOT,
  answers: Readonly<Record<string, RedfishRequester>> = {},
): Promise<ProbedTree> {
  return probeTranscript(Transcript.parse(tree), rootPath, answers);
}
