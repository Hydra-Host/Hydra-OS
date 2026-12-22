import { isRecord } from './type-guards';

export function isError(error: unknown): error is Error {
  return error instanceof Error;
}

export function hasErrnoCode(error: unknown): error is Error & { code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string';
}

export function getErrorMessage(error: unknown): string {
  if (isError(error)) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  if (isRecord(error) && typeof error.message === 'string') {
    return error.message;
  }
  return 'An unknown error occurred';
}

// Property access instead of `error.cause`: consumers compile this source under
// pre-es2022 TS libs where the Error type does not declare `cause` yet.
function causeOf(error: unknown): unknown {
  if (error instanceof Error) return (error as Error & { cause?: unknown }).cause;
  return isRecord(error) ? error.cause : undefined;
}

function codeOf(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code;
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
}

const TLS_CERT_VERIFICATION_ERROR_CODES: ReadonlySet<string> = new Set([
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_UNTRUSTED',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

// node https puts the code on the error, undici's fetch on its cause; an own `code` of any type hides the cause
export function isTlsCertVerificationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = causeOf(error);
  const code = 'code' in error ? error.code : isRecord(cause) ? cause.code : undefined;
  return typeof code === 'string' && TLS_CERT_VERIFICATION_ERROR_CODES.has(code);
}

/** Message plus the `cause` chain, so a wrapped runtime error ("fetch failed") names the real reason. */
export function describeError(error: unknown): string {
  const parts = [getErrorMessage(error)];
  let cause = causeOf(error);
  for (let depth = 0; cause !== undefined && depth < 5; depth += 1) {
    const code = codeOf(cause);
    parts.push(code === undefined ? getErrorMessage(cause) : `${getErrorMessage(cause)} [${code}]`);
    cause = causeOf(cause);
  }
  return parts.join(': ');
}

export function ensureError(error: unknown): Error {
  if (isError(error)) {
    return error;
  }

  const message = getErrorMessage(error);
  if (typeof error === 'string') {
    return new Error(message);
  }

  const normalizedError = new Error(message);
  Object.defineProperty(normalizedError, 'cause', {
    configurable: true,
    value: error,
    writable: true,
  });
  return normalizedError;
}

export const unwrapErrorMessage = (error: unknown, defaultMessage?: string): string => {
  const pick = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
  const record = isRecord(error) ? error : undefined;
  const body = record && isRecord(record.body) ? record.body : undefined;
  const response = record && isRecord(record.response) ? record.response : undefined;
  const responseData = response && isRecord(response.data) ? response.data : undefined;
  return (
    pick(body?.message) ??
    pick(record?.message) ??
    pick(record?.error) ??
    pick(responseData?.message) ??
    defaultMessage ??
    'An unknown error occurred'
  );
};
