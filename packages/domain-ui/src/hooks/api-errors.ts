import { isRecord } from '@repo/utils';

export const httpStatusOf = (error: unknown): number | undefined =>
  isRecord(error) && typeof error.status === 'number' ? error.status : undefined;

export const isForbiddenError = (error: unknown): boolean => httpStatusOf(error) === 403;

export const isNotFoundError = (error: unknown): boolean => httpStatusOf(error) === 404;

export function isTsRestErrorResponse(value: unknown): value is { status: number; body: unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'status' in value &&
    typeof value.status === 'number' &&
    'body' in value
  );
}

function hasStatus<R extends { status: number }, S extends number>(
  response: R,
  status: S,
): response is Extract<R, { status: S }> {
  return response.status === status;
}

export function isOk<R extends { status: number }>(response: R): response is Extract<R, { status: 200 }> {
  return hasStatus(response, 200);
}

// any other status is thrown whole, the same shape the tsr query hooks surface as their error
export function bodyFor<R extends { status: number; body: unknown }, S extends number>(
  response: R,
  status: S,
): Extract<R, { status: S }>['body'] {
  if (!hasStatus(response, status)) throw response;
  return response.body;
}

export function okBody<R extends { status: number; body: unknown }>(response: R): Extract<R, { status: 200 }>['body'] {
  return bodyFor(response, 200);
}
