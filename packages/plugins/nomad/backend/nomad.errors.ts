/** Structured Nomad HTTP error: a 3xx (not followed), 4xx or 5xx answer, or status 0 for a network error. */
export class NomadHttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly path: string;
  readonly method: string;

  constructor(args: { method: string; path: string; status: number; body: unknown; message?: string }) {
    const summary =
      typeof args.body === 'string' && args.body.length > 0
        ? args.body
        : typeof args.body === 'object' && args.body !== null && 'message' in args.body
          ? String((args.body as { message: unknown }).message)
          : `HTTP ${args.status}`;
    super(args.message ?? `Nomad ${args.method} ${args.path} failed: ${summary}`);
    this.name = 'NomadHttpError';
    this.status = args.status;
    this.body = args.body;
    this.path = args.path;
    this.method = args.method;
  }
}

/** An ID that cannot be one path segment of a Nomad URL; no request was sent. */
export class NomadInvalidIdError extends Error {
  override readonly name = 'NomadInvalidIdError';
}

/** True when Nomad answered 404: the job or Variable asked for is not there. */
export function isNomadNotFound(error: unknown): boolean {
  return error instanceof NomadHttpError && error.status === 404;
}
