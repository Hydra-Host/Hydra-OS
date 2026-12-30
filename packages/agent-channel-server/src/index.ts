export * from './agent-log/agent-log-normalize';
export * from './agent-log/logging-constants';
export * from './agent-log/utf8-truncate';
export * from './auth-subject';
export * from './session-integrity';
export * from './constants';
export * from './dispatch/dispatch-envelope';
export * from './dispatch/dispatch-tracing';
// The dispatcher's structural ports collide with the registry's real class/handle names; alias them.
export {
  Dispatcher,
  QUEUE_PUT_TIMEOUT_S,
  type AgentVersionGate,
  type CancelEventLike,
  type DispatchLogger,
  type DispatchMeta,
  type DispatchMetaArgs,
  type DispatchOptions,
  type DispatcherCancelWorkEnvelope,
  type ConnectionRegistry as DispatcherConnectionRegistry,
  type DispatcherQueue,
  type ResultPublisher as DispatcherResultPublisher,
  type DispatcherServerMessage,
  type SessionHandle as DispatcherSessionHandle,
  type DispatcherWorkRequestEnvelope,
} from './dispatch/dispatcher.service';
export * from './dispatch/grpc.exceptions';
export * from './dispatch/progress-snapshot';
export * from './dispatch/protobuf-codec';
export { AgentServicer, classifyCollectorPartial } from './gateway/agent.servicer';
// GrpcStatusCode is canonical here; WorkResponseStatus is re-exported by protobuf-codec's star export.
export {
  BundleArtifact,
  GrpcStatusCode,
  PartialResultStatus,
  Readiness,
  type AgentBundleConfigPort,
  type AgentRegistrationRequest,
  type AgentServicerDeps,
  type AgentServicerLogger,
  type AgentServicerLoggerContext,
  type AgentTokenServicePort,
  type AgentUpgradeServicePort,
  type AgentVersionConfigPort,
  type AuthContextPort,
  type BootstrapExchangePort,
  type BridgeRegistryReaderPort,
  type BuildEndpointsFn,
  type BundleChunkMsg,
  type BundleRequestMsg,
  type ConnectionRegistryPort,
  type ConsoleFrameEnvelopeMsg,
  type ConsoleStreamPort,
  type DeviceCredentialMsg,
  type GrpcConfigPort,
  type HostsEntriesForPeerFn,
  type LeaderConfigPort,
  type LiveSessionRecorderPort,
  type AgentSessionEvent,
  type AgentSessionForwardArgs,
  type AgentSessionRecorderPort,
  type LogBatchRequest,
  type LogEntryRequest,
  type MaybeEnqueueCollectionFn,
  type OnSessionLiveFn,
  type OperationErrorWire,
  type PartialResultRequest,
  type PhoneHomeAck,
  type PhoneHomeRequestMsg,
  type ReadFileFn,
  type RedisCachePort,
  type RenewTokenAck,
  type RenewTokenRequestMsg,
  type ReportLogsAck,
  type ReportPartialResultAck,
  type ReportProgressAck,
  type ReportResultAck,
  type ReportTracesAck,
  type ResultPublisherPort,
  type ResultsAdapterPort,
  type ServerMessage,
  type ServicerContextLike,
  type SessionAcceptedMsg,
  type SessionLiveEvent,
  type TraceBatchRequest,
  type TraceRelayPort,
  type WorkProgressRequest,
  type WorkResponseRequest,
  type ZctrlRegistryReaderPort,
} from './gateway/agent.servicer.types';
// The interceptor's local GrpcStatusCode subset is intentionally not exported; use the canonical enum above.
export type { Http1DropReason } from './gateway/alpn-split-listener';
export {
  DeviceAuthInterceptor,
  extractBearer,
  type AuthContextBinder,
  type AuthInterceptorLogger,
  type GrpcMetadata,
  type InterceptableCall,
  type TokenVerifierPort,
} from './gateway/auth.interceptor';
export * from './gateway/grpc-server.service';
export * from './gateway/grpc-transport.factory';
export * from './gateway/grpc.config';
export * from './gateway/peer-parse';
export * from './gateway/tls-server-credentials';
export * from './gateway/upgrade-errors';
export * from './logging';
export * from './registry/connection-registry.service';
export * from './registry/connection-registry.types';
export * from './topology/endpoints';
export * from './topology/topology-types';
export * from './wire-coerce';
