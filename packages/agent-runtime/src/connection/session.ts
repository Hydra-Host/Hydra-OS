import { create } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import { Code, ConnectError } from '@connectrpc/connect';

import {
  LOG_MARKER_CANCEL_WORK,
  LOG_MARKER_DISPATCH_THROTTLED,
  LOG_MARKER_SESSION_ACCEPTED,
  LOG_MARKER_WORK_RECEIVED,
  makeLogger,
  protoToZodWorkRequest,
  zodCollectionResultToPartialResult,
  zodWorkProgressToProto,
  zodWorkResponseToProto,
  type AgentConfig,
} from '@repo/agent-channel-client';
import type { AgentService, BridgeEndpoint } from '@repo/agent-channel-client/gen/brokkr/agent/v1/agent_pb';
import {
  AgentRegistrationSchema,
  Arch,
  BundleRequest_Artifact,
  BundleRequestSchema,
  FirewallFailure,
  FirewallState,
  Readiness,
} from '@repo/agent-channel-client/gen/brokkr/agent/v1/agent_pb';
import {
  OperationErrorSchema,
  WorkResponseSchema as ProtoWorkResponseSchema,
  WorkResponse_Status,
} from '@repo/agent-channel-client/gen/brokkr/agent/v1/work_pb';
import { getErrorMessage } from '@repo/utils';
import { PROTOCOL_VERSION } from '@repo/zctrl-agent-protocol';
import { dispatch } from '../dispatch/dispatcher';
import type { RegistrationLookup } from '../dispatch/registry';
import type { ResultOutbox } from './result-outbox';
import type { ResultReporter } from './result-reporter';
const logger = makeLogger('session');

type AgentServiceClient = Client<typeof AgentService>;

// Auth codes deliberately excluded: usually a transient token-expiry race before TokenRenewer fires; permanent eviction would strand a single-controller zone until restart.
const PERMANENT_GRPC_CODES: ReadonlySet<Code> = new Set([Code.InvalidArgument, Code.NotFound, Code.FailedPrecondition]);

export interface HostsEntryView {
  ip: string;
  hostname: string;
}

export interface SessionCallbacks {
  onRegistered: (endpoints: ReadonlyArray<{ address: string; bridge_id: string }>) => void;
  onTopologyUpdate: (
    endpoints: ReadonlyArray<{ address: string; bridge_id: string }>,
    hostsEntries: ReadonlyArray<HostsEntryView>,
  ) => void;
}

export interface SessionResult {
  permanent: boolean;
}

/** Host facts the agent states at registration; every field is optional (unset = not tracked). */
export interface RegistrationFacts {
  nomadCertsPresent?: boolean;
  netbirdConnected?: boolean;
  firewall?: FirewallFact;
}

/** Firewall enforcement as the agent knows it: `digest` is the confirmed ruleset, not proof it is live. */
export interface FirewallFact {
  state: 'none' | 'applied' | 'failed';
  failure?: 'apply_failed' | 'input_unusable' | 'restore_failed';
  digest?: string;
}

const FIREWALL_STATES = {
  none: FirewallState.NONE,
  applied: FirewallState.APPLIED,
  failed: FirewallState.FAILED,
} as const;

const FIREWALL_FAILURES = {
  apply_failed: FirewallFailure.APPLY_FAILED,
  input_unusable: FirewallFailure.INPUT_UNUSABLE,
  restore_failed: FirewallFailure.RESTORE_FAILED,
} as const;

function firewallFields(fact: FirewallFact | undefined) {
  if (fact === undefined) return {};
  return {
    firewallState: FIREWALL_STATES[fact.state],
    ...(fact.failure === undefined ? {} : { firewallFailure: FIREWALL_FAILURES[fact.failure] }),
    ...(fact.digest === undefined ? {} : { firewallRulesetDigest: fact.digest }),
  };
}

export interface SessionRuntime {
  agentVersion: string;
  registry: RegistrationLookup;
  /** When set, a terminal result that exhausts every zone controller is parked here and replayed on the next session. */
  outbox?: ResultOutbox;
  /** Evaluated per session attempt so a reconnect reports the host's current state. */
  collectRegistrationFacts?: () => Promise<RegistrationFacts>;
}

// A failing fact probe must never block the session: the fact is simply left unset.
async function registrationFacts(runtime: SessionRuntime, zctrlAddr: string): Promise<RegistrationFacts> {
  if (runtime.collectRegistrationFacts === undefined) return {};
  try {
    return await runtime.collectRegistrationFacts();
  } catch (err) {
    logger.warn('registration fact probe failed; registering without facts', {
      address: zctrlAddr,
      err: getErrorMessage(err),
    });
    return {};
  }
}

function toTopology(endpoints: readonly BridgeEndpoint[]): ReadonlyArray<{ address: string; bridge_id: string }> {
  return endpoints.map((ep) => ({ address: ep.address, bridge_id: ep.bridgeId }));
}

function detectArch(): Arch {
  switch (process.arch) {
    case 'x64':
      return Arch.AMD64;
    case 'arm64':
      return Arch.ARM64;
    default:
      return Arch.UNSPECIFIED;
  }
}

export async function runSession(
  client: AgentServiceClient,
  zctrlAddr: string,
  config: AgentConfig,
  reporter: ResultReporter,
  callbacks: SessionCallbacks,
  signal: AbortSignal,
  runtime: SessionRuntime,
): Promise<SessionResult> {
  const facts = await registrationFacts(runtime, zctrlAddr);
  const registration = create(AgentRegistrationSchema, {
    protocolVersion: PROTOCOL_VERSION,
    deviceId: config.device_id,
    agentVersion: runtime.agentVersion,
    arch: detectArch(),
    readiness: Readiness.READY,
    ...(facts.nomadCertsPresent === undefined ? {} : { nomadCertsPresent: facts.nomadCertsPresent }),
    ...(facts.netbirdConnected === undefined ? {} : { netbirdConnected: facts.netbirdConnected }),
    ...firewallFields(facts.firewall),
  });

  const sessionAbort = new AbortController();
  const onExternalAbort = () => sessionAbort.abort();
  if (signal.aborted) {
    return { permanent: false };
  }
  signal.addEventListener('abort', onExternalAbort, { once: true });

  const inflightAborts = new Map<string, AbortController>();

  let activeDispatches = 0;

  try {
    logger.info('opening gRPC session', { address: zctrlAddr });

    const stream = client.openSession(registration, {
      signal: sessionAbort.signal,
    });

    let registered = false;

    for await (const msg of stream) {
      switch (msg.kind.case) {
        case 'sessionAccepted': {
          const accepted = msg.kind.value;
          logger.info(LOG_MARKER_SESSION_ACCEPTED, {
            address: zctrlAddr,
            bridge_id: accepted.bridgeId,
          });
          // Don't fail the session on version mismatch — staying alive lets the upgrade dispatch land.
          if (accepted.agentVersion && accepted.agentVersion !== runtime.agentVersion) {
            logger.warn('agent version drift detected', {
              address: zctrlAddr,
              bridge_id: accepted.bridgeId,
              agent_version: runtime.agentVersion,
              bridge_expected_version: accepted.agentVersion,
            });
          }
          registered = true;
          callbacks.onRegistered(toTopology(accepted.topology));
          break;
        }

        case 'workRequest': {
          if (!registered) {
            logger.warn('received work_request before session_accepted, ignoring', {
              address: zctrlAddr,
            });
            break;
          }
          const protoReq = msg.kind.value;
          const parsed = protoToZodWorkRequest(protoReq);
          if (!parsed.ok) {
            logger.warn('work_request has invalid input bytes, replying with failure', {
              address: zctrlAddr,
              work_id: protoReq.workId,
              operation: protoReq.operation,
              error: parsed.response.error?.message,
            });
            reporter
              .reportResult(zodWorkResponseToProto(parsed.response), {
                preferredZctrl: zctrlAddr,
              })
              .catch((err: unknown) =>
                logger.warn('reportResult failed for invalid-input response', {
                  work_id: protoReq.workId,
                  err: getErrorMessage(err),
                }),
              );
            break;
          }
          const zodReq = parsed.request;
          if (!zodReq.timeout_ms || zodReq.timeout_ms <= 0) {
            zodReq.timeout_ms = config.agent.work_timeout_default_ms;
          }
          logger.info(LOG_MARKER_WORK_RECEIVED, {
            address: zctrlAddr,
            operation: zodReq.operation,
            work_id: zodReq.work_id,
            job_id: zodReq.job_id,
          });

          const reportErr = (rpc: string) => (err: unknown) =>
            logger.warn(`${rpc} failed after all zone controller attempts`, {
              work_id: zodReq.work_id,
              err: getErrorMessage(err),
            });

          // Per dispatch, not per work_id: a re-dispatched work_id must report progress again.
          const progressAbort = new AbortController();
          const settleProgress = () => progressAbort.abort();

          const sendFn = (
            outMsg:
              | import('@repo/zctrl-agent-protocol').WorkResponse
              | import('@repo/zctrl-agent-protocol').WorkProgress
              | import('@repo/zctrl-agent-protocol').CollectionResult,
          ): void | Promise<void> => {
            const opts = { preferredZctrl: zctrlAddr };
            switch (outMsg.type) {
              case 'work.response':
                return reporter
                  .reportResult(zodWorkResponseToProto(outMsg), opts)
                  .then(settleProgress, async (err: unknown) => {
                    reportErr('reportResult')(err);
                    if (runtime.outbox === undefined) throw err;
                    // Parked = durably queued; the dispatcher may treat the result as settled.
                    await runtime.outbox.enqueue(outMsg);
                    settleProgress();
                  });
              case 'work.progress':
                // Progress landing after its terminal result reads as a stale line in the hub timeline.
                if (progressAbort.signal.aborted) break;
                reporter
                  .reportProgress(zodWorkProgressToProto(outMsg), { ...opts, signal: progressAbort.signal })
                  .catch(reportErr('reportProgress'));
                break;
              case 'collection.result':
                return reporter
                  .reportPartialResult(zodCollectionResultToPartialResult(outMsg), opts)
                  .catch((err: unknown) => {
                    reportErr('reportPartialResult')(err);
                    throw err;
                  });
            }
          };

          const fetchArtifact = (sha256: string, artifact: 'bundle' | 'unit' | 'config'): AsyncIterable<Uint8Array> => {
            const artifactEnum =
              artifact === 'unit'
                ? BundleRequest_Artifact.UNIT
                : artifact === 'config'
                  ? BundleRequest_Artifact.CONFIG
                  : BundleRequest_Artifact.BUNDLE;
            const request = create(BundleRequestSchema, { sha256, artifact: artifactEnum });
            const bundleStream = client.fetchBundle(request, { signal: sessionAbort.signal });
            return (async function* () {
              for await (const chunk of bundleStream) {
                yield chunk.data;
              }
            })();
          };

          if (inflightAborts.has(zodReq.work_id)) {
            logger.warn('duplicate work_id while prior dispatch still in-flight', {
              address: zctrlAddr,
              work_id: zodReq.work_id,
              operation: zodReq.operation,
            });
            const alreadyInProgress = create(ProtoWorkResponseSchema, {
              workId: zodReq.work_id,
              status: WorkResponse_Status.ALREADY_IN_PROGRESS,
            });
            reporter.reportResult(alreadyInProgress, { preferredZctrl: zctrlAddr }).catch(reportErr('reportResult'));
            break;
          }

          if (activeDispatches >= config.agent.max_concurrent_dispatches) {
            logger.warn(LOG_MARKER_DISPATCH_THROTTLED, {
              address: zctrlAddr,
              work_id: zodReq.work_id,
              operation: zodReq.operation,
              inflight: activeDispatches,
              cap: config.agent.max_concurrent_dispatches,
            });
            const throttled = create(ProtoWorkResponseSchema, {
              workId: zodReq.work_id,
              status: WorkResponse_Status.FAILURE,
              error: create(OperationErrorSchema, {
                code: 'THROTTLED',
                message: `agent at dispatch capacity (${config.agent.max_concurrent_dispatches}); retry`,
              }),
            });
            reporter.reportResult(throttled, { preferredZctrl: zctrlAddr }).catch(reportErr('reportResult'));
            break;
          }

          const workCtrl = new AbortController();
          const onSessionAbortForWork = () => workCtrl.abort();
          if (sessionAbort.signal.aborted) {
            workCtrl.abort();
          } else {
            sessionAbort.signal.addEventListener('abort', onSessionAbortForWork, { once: true });
          }
          inflightAborts.set(zodReq.work_id, workCtrl);
          activeDispatches += 1;
          let released = false;
          const releaseDispatch = (): void => {
            if (released) return;
            released = true;
            activeDispatches -= 1;
            // Don't evict a retried dispatch that replaced us.
            if (inflightAborts.get(zodReq.work_id) === workCtrl) {
              inflightAborts.delete(zodReq.work_id);
            }
            sessionAbort.signal.removeEventListener('abort', onSessionAbortForWork);
          };

          void dispatch(zodReq, sendFn, {
            registry: runtime.registry,
            parentSignal: workCtrl.signal,
            onCancellationSettled: releaseDispatch,
            fetchArtifact,
          })
            .finally(releaseDispatch)
            .catch((err) => {
              logger.error('dispatch promise escaped', {
                work_id: zodReq.work_id,
                err: getErrorMessage(err),
              });
            });
          break;
        }

        case 'topologyUpdate': {
          const update = msg.kind.value;
          logger.debug('gRPC topology update', {
            address: zctrlAddr,
            bridges: update.bridges.length,
            hosts_entries: update.hostsEntries.length,
          });
          callbacks.onTopologyUpdate(
            toTopology(update.bridges),
            update.hostsEntries.map((e) => ({ ip: e.ip, hostname: e.hostname })),
          );
          break;
        }

        case 'cancelWork': {
          const cancel = msg.kind.value;
          const ctrl = inflightAborts.get(cancel.workId);
          if (ctrl) {
            logger.info(LOG_MARKER_CANCEL_WORK, {
              address: zctrlAddr,
              work_id: cancel.workId,
              reason: cancel.reason,
            });
            ctrl.abort();
          } else {
            logger.debug('cancel_work: no in-flight dispatch matches; already finished or never received', {
              address: zctrlAddr,
              work_id: cancel.workId,
              reason: cancel.reason,
            });
          }
          break;
        }

        default:
          logger.debug('ignoring unknown ServerMessage kind', {
            address: zctrlAddr,
            kind: msg.kind.case,
          });
      }
    }

    logger.info('gRPC session stream ended', { address: zctrlAddr });
    return { permanent: false };
  } catch (error) {
    if (sessionAbort.signal.aborted) {
      logger.info('gRPC session aborted', { address: zctrlAddr });
      return { permanent: false };
    }

    if (error instanceof ConnectError) {
      const permanent = PERMANENT_GRPC_CODES.has(error.code);
      logger.error('gRPC session error', {
        address: zctrlAddr,
        code: Code[error.code],
        message: error.message,
        permanent,
      });
      return { permanent };
    }

    logger.error('gRPC session unexpected error', {
      address: zctrlAddr,
      err: getErrorMessage(error),
    });
    return { permanent: false };
  } finally {
    signal.removeEventListener('abort', onExternalAbort);
    // Abort in-flight dispatches on session exit so subprocesses don't linger.
    if (!sessionAbort.signal.aborted) {
      sessionAbort.abort();
    }
  }
}
