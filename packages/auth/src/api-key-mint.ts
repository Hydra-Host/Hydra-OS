import type { AuthClient } from './index.ts';

type CreateApiKey = AuthClient['api']['createApiKey'];
export type MintApiKeyBody = NonNullable<Parameters<CreateApiKey>[0]>['body'];
export type MintedApiKey = Awaited<ReturnType<CreateApiKey>>;

/** Fields mint/revoke callers need after createApiKey; full Better Auth rows remain assignable. */
export type MintedApiKeySummary = {
  id: string;
  key: string;
  name: string | null;
  rateLimitEnabled: boolean;
  expiresAt: Date | null;
  createdAt: Date;
};

export interface ApiKeyMintDeps<TMinted extends MintedApiKeySummary = MintedApiKeySummary> {
  authClient: {
    api: {
      createApiKey(args: { body: MintApiKeyBody }): Promise<TMinted | null>;
      deleteApiKey(args: { body: { keyId: string }; headers?: Record<string, string> }): Promise<{ success: boolean }>;
    };
  };
  prisma: {
    apiKey: {
      update(args: {
        where: { id: string };
        data: { organizationId: string; operatorScopeGranted: boolean };
      }): Promise<unknown>;
      delete(args: { where: { id: string } }): Promise<unknown>;
    };
  };
  logger: { warn(message: string): void; error(message: string): void };
}

export interface MintApiKeyWithOrgScopeInput<
  TMinted extends MintedApiKeySummary = MintedApiKeySummary,
> extends ApiKeyMintDeps<TMinted> {
  body: MintApiKeyBody;
  organizationId: string;
  /** Whether a caller in the operator audience makes the key. Never a value from a request body. */
  operatorScopeGranted: boolean;
  logLabel: string;
  headers?: Record<string, string>;
}

export interface DeleteApiKeyInput extends ApiKeyMintDeps {
  keyId: string;
  logLabel: string;
  headers?: Record<string, string>;
}

export interface RevokeApiKeyInput extends DeleteApiKeyInput {
  recordRevocation(): Promise<void>;
}

export const API_KEY_REVOKED_ACTION = 'api-key.revoked';

export interface ApiKeyRevocationRow {
  userId: string;
  name: string | null;
  start: string | null;
  permissions: string | null;
}

export function apiKeyRevocationDetail(
  row: ApiKeyRevocationRow,
  kind: 'service-user-key' | 'deployment-key' | 'staff-key',
  disabled: boolean,
) {
  return {
    ownerUserId: row.userId,
    name: row.name,
    start: row.start,
    permissions: row.permissions,
    kind,
    disabled,
  };
}

async function deleteApiKeyRow(
  { authClient, prisma, logger, keyId, headers }: DeleteApiKeyInput,
  unavailableMessage: string,
): Promise<void> {
  const deleted = await authClient.api
    .deleteApiKey(headers === undefined ? { body: { keyId } } : { body: { keyId }, headers })
    .catch(() => null);
  if (deleted?.success) return;
  logger.warn(unavailableMessage);
  await prisma.apiKey.delete({ where: { id: keyId } });
}

export async function revokeApiKeyWithFallback(input: RevokeApiKeyInput): Promise<void> {
  await input.recordRevocation();
  await deleteApiKeyRow(
    input,
    `Better Auth delete unavailable for ${input.logLabel} ${input.keyId}; deleting the row directly`,
  );
}

async function rollBackOrphanedApiKey(input: DeleteApiKeyInput): Promise<void> {
  try {
    await deleteApiKeyRow(
      input,
      `Better Auth rollback unavailable for orphaned ${input.logLabel} ${input.keyId}; deleting the row directly`,
    );
  } catch (error) {
    // not getErrorMessage: node loads this file as source and cannot load the root @repo/utils export
    const reason = error instanceof Error ? error.message : String(error);
    input.logger.error(
      `Failed to roll back orphaned ${input.logLabel} ${input.keyId} after org-scope update failure: ${reason}`,
    );
  }
}

export async function mintApiKeyWithOrgScope<TMinted extends MintedApiKeySummary>({
  body,
  organizationId,
  operatorScopeGranted,
  ...deps
}: MintApiKeyWithOrgScopeInput<TMinted>): Promise<TMinted | null> {
  const result = await deps.authClient.api.createApiKey({ body });
  if (!result) return result;

  try {
    await deps.prisma.apiKey.update({ where: { id: result.id }, data: { organizationId, operatorScopeGranted } });
  } catch (error) {
    await rollBackOrphanedApiKey({ ...deps, keyId: result.id });
    throw error;
  }

  return result;
}
