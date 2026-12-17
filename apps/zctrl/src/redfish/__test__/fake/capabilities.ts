import type { FakeProvenance } from './personalities.js';

export interface FakeCapability {
  readonly id: string;
  readonly built: boolean;
  readonly provenance: FakeProvenance;
  readonly selfTest: string;
}

export const FAKE_CAPABILITIES: readonly FakeCapability[] = [
  { id: 'treeServe', built: true, provenance: 'hardwareTranscript', selfTest: 'serves the stored tree with an ETag per document' },
  { id: 'unknownGet404', built: true, provenance: 'assumed', selfTest: 'answers an unknown GET with 404 and records the miss' },
  { id: 'errorBodyStatus', built: true, provenance: 'assumed', selfTest: 'serves a stored error body with the status its first MessageId maps to' },
  { id: 'nonJsonPageAsError', built: true, provenance: 'assumed', selfTest: 'serves a stored non-JSON page as a 500 text page' },
  { id: 'settingsSemantics', built: true, provenance: 'hardwareTranscript', selfTest: 'shows pending attributes per settings semantics and merges setup sections' },
  { id: 'applyOnReset', built: true, provenance: 'assumed', selfTest: 'applies pending attributes on reset, on the job only, never, or from a later reset' },
  { id: 'etagPolicy', built: true, provenance: 'assumed', selfTest: 'issues ETags and answers 428 without If-Match and 412 on a stale one' },
  { id: 'patchReplyKnobs', built: true, provenance: 'assumed', selfTest: 'scripts read-only-dependent, retry, bare and refused PATCH replies' },
  { id: 'documentPatch', built: true, provenance: 'assumed', selfTest: 'merges a PATCH into a known non-settings document, bumps its ETag and answers 405 for an unknown target' },
  { id: 'dellJobModel', built: true, provenance: 'vendorDoc', selfTest: 'creates, lists and completes a BIOS configuration job, or refuses it' },
  { id: 'resetModel', built: true, provenance: 'hardwareTranscript', selfTest: 'moves PowerState and LastResetTime on reset as the personality says' },
  { id: 'httpAdapter', built: true, provenance: 'assumed', selfTest: 'serves the same documents over HTTP on 127.0.0.1:0' },
  { id: 'outageRefused', built: true, provenance: 'assumed', selfTest: 'refuses connections like an unreachable BMC and tapes the refusal' },
  { id: 'requestTape', built: true, provenance: 'assumed', selfTest: 'tapes GET responses by sha256 and writes in full' },
  { id: 'errorDialect', built: false, provenance: 'hardwareTranscript', selfTest: 'classifies the corpus error bodies by MessageId' },
  { id: 'identityProbe', built: false, provenance: 'hardwareTranscript', selfTest: 'serves the Chassis and Manager reads of the identity probe' },
  { id: 'settingsDeferral', built: false, provenance: 'assumed', selfTest: 're-reads registry flags after each fence' },
  { id: 'unhideAfterFence', built: false, provenance: 'assumed', selfTest: 'un-hides a dependent attribute after its fence on an opaque X13 registry' },
  { id: 'managerReset', built: false, provenance: 'vendorDoc', selfTest: 'resets the Manager and proves its return' },
  { id: 'firmwareInventory', built: false, provenance: 'hardwareTranscript', selfTest: 'serves FirmwareInventory members' },
  { id: 'httpsAdapter', built: false, provenance: 'assumed', selfTest: 'serves the tree over pinned TLS' },
  { id: 'taskModel', built: false, provenance: 'vendorDoc', selfTest: 'runs a DMTF task through a firmware push' },
  { id: 'postProgress', built: false, provenance: 'assumed', selfTest: 'reports POST progress after a reset' },
];

export function fakeCapability(id: string): FakeCapability {
  const found = FAKE_CAPABILITIES.find((capability) => capability.id === id);
  if (found === undefined) throw new Error(`no fake capability ${id}`);
  return found;
}
