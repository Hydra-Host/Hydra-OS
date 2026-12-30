import { SSO_CALLBACK_PATH } from '@repo/api-client';

export interface SessionCreationRequest {
  path?: string;
  context: object;
}

/** The SSO provider that creates a session, or `null` when the request is not an SSO callback. */
export function resolveSessionSsoProviderId(
  request: SessionCreationRequest | null | undefined,
  sharedCallbackProviderId: (authContext: object) => string | undefined,
): string | null {
  if (request?.path !== SSO_CALLBACK_PATH) return null;
  return sharedCallbackProviderId(request.context) ?? null;
}
