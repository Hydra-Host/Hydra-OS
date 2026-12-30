import { Logger } from '@nestjs/common';

import { type ActiveOrganizationSource, resolveActiveOrganizationId } from './active-organization.ts';

export interface PasswordResetEvent {
  userId: string;
  email: string;
  /** The organization the user's last session was in, else their default, else their oldest; null for a user with no memberships. */
  organizationId: string | null;
}

type PasswordResetEventCallback = (event: PasswordResetEvent) => Promise<void>;

type ResetUser = { id: string; email: string };

const logger = new Logger('PasswordResetEvents');

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const logFailure = (kind: string, user: ResetUser, error: unknown) =>
  logger.error(`password reset ${kind} event failed user=${user.id}: ${errorMessage(error)}`);

interface PasswordResetEventsInput {
  source: ActiveOrganizationSource;
  onRequested?: PasswordResetEventCallback;
  onCompleted?: PasswordResetEventCallback;
}

export function createPasswordResetEvents({ source, onRequested, onCompleted }: PasswordResetEventsInput) {
  const write = async (
    kind: string,
    callback: PasswordResetEventCallback,
    user: ResetUser,
    organizationId: string | null,
  ) => {
    try {
      await callback({ userId: user.id, email: user.email, organizationId });
    } catch (error) {
      logFailure(kind, user, error);
    }
  };
  const organizations = new WeakMap<object, string | null>();
  return {
    completing: async (request: object, user: ResetUser): Promise<void> => {
      if (!onCompleted) return;
      try {
        organizations.set(request, await resolveActiveOrganizationId(source, user.id));
      } catch (error) {
        logFailure('completion', user, error);
      }
    },
    requested: onRequested
      ? (user: ResetUser): void => {
          void resolveActiveOrganizationId(source, user.id).then(
            (organizationId) => write('request', onRequested, user, organizationId),
            (error: unknown) => logFailure('request', user, error),
          );
        }
      : undefined,
    completed: onCompleted
      ? (request: object | undefined, user: ResetUser): void => {
          const organizationId = request && organizations.get(request);
          if (organizationId === undefined) {
            logger.warn(
              `password reset completion event dropped user=${user.id}: the reset has no organization lookup`,
            );
            return;
          }
          void write('completion', onCompleted, user, organizationId);
        }
      : undefined,
  };
}
