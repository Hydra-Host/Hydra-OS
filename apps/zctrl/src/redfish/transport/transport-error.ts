import { getErrorMessage, hasErrnoCode, isTlsCertVerificationError } from '@repo/utils';

export const TRANSPORT_FAILURE_CAUSES = [
  'refused',
  'reset',
  'hostUnreachable',
  'dnsFailure',
  'timeout',
  'tls',
  'unknown',
] as const;

export type TransportFailureCause = (typeof TRANSPORT_FAILURE_CAUSES)[number];

export interface TransportFailure {
  readonly cause: TransportFailureCause;
  readonly detail: string;
  readonly errorName: string;
}

const CAUSE_BY_CODE: ReadonlyMap<string, TransportFailureCause> = new Map<string, TransportFailureCause>([
  ['ECONNREFUSED', 'refused'],
  ['ECONNRESET', 'reset'],
  ['EPIPE', 'reset'],
  ['EHOSTUNREACH', 'hostUnreachable'],
  ['ENETUNREACH', 'hostUnreachable'],
  ['EADDRNOTAVAIL', 'hostUnreachable'],
  ['ENOTFOUND', 'dnsFailure'],
  ['EAI_AGAIN', 'dnsFailure'],
  ['EPROTO', 'tls'],
]);

const TIMEOUT_ERROR_NAMES: ReadonlySet<string> = new Set(['TimeoutError', 'AbortError']);

function failureCause(error: unknown): TransportFailureCause {
  if (isTlsCertVerificationError(error)) return 'tls';
  const byCode = hasErrnoCode(error) ? CAUSE_BY_CODE.get(error.code) : undefined;
  if (byCode !== undefined) return byCode;
  return error instanceof Error && TIMEOUT_ERROR_NAMES.has(error.name) ? 'timeout' : 'unknown';
}

export function classifyTransportError(error: unknown): TransportFailure {
  return {
    cause: failureCause(error),
    detail: error instanceof Error && error.cause instanceof Error ? error.cause.message : getErrorMessage(error),
    errorName: error instanceof Error ? error.constructor.name : typeof error,
  };
}
