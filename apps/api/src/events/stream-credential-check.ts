import { HttpException, Injectable } from '@nestjs/common';
import type { Session } from '@repo/auth';
import { RbacResolverService } from '@repo/auth/rbac';
import { randomUUID } from 'crypto';
import { exhaustMap, filter, from, interval, map, Observable, take } from 'rxjs';
import { buildApiKeyIdentityContext } from 'src/auth/api-key-identity';
import { AuthRepository } from 'src/auth/auth.repo';
import { AuthType, type IdentityContext } from 'src/auth/identity-context';
import { buildSessionIdentityContext, sessionHostMatches } from 'src/auth/session-identity';
import { OperatorAudienceService } from 'src/common/authz/operator-audience';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { resolveDeviceEventViewer } from './device-event-viewer';
import type { EventViewer } from './events.types';

export const STREAM_RECHECK_INTERVAL_MS = 30_000;
export const STREAM_RECHECK_MAX_CONSECUTIVE_ERRORS = 2;

type StreamCredential =
  | { kind: 'api-key'; key: { id: string; referenceId: string; name: string | null | undefined } }
  | { kind: 'session'; sessionId: string };

/** What an open stream keeps of its caller: identifiers only, never a key or a session token. */
export interface StreamSubject {
  credential: StreamCredential;
  onStaffHost: boolean;
  viewer: EventViewer;
}

@Injectable()
export class StreamCredentialCheck {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly repo: AuthRepository,
    private readonly rbacResolver: RbacResolverService,
    private readonly operatorAudience: OperatorAudienceService,
    private readonly contextService: ContextService,
    @Logger(StreamCredentialCheck.name) private readonly logger: LoggerService,
  ) {}

  /** Captures the caller of the request in flight and returns a stream that emits once its credential or scope no longer holds. */
  watch(viewer: EventViewer): Observable<void> {
    const subject = this.capture(viewer);
    const failures = { consecutive: 0 };
    return interval(STREAM_RECHECK_INTERVAL_MS).pipe(
      exhaustMap(() => from(this.isRevoked(subject, failures))),
      filter(Boolean),
      take(1),
      map(() => undefined),
    );
  }

  private capture(viewer: EventViewer): StreamSubject {
    const identity = this.contextService.requireIdentity;
    const onStaffHost = this.contextService.onStaffHost;
    switch (identity.authType) {
      case AuthType.ApiKey:
        return {
          credential: {
            kind: 'api-key',
            key: { id: identity.apiKey.id, referenceId: identity.apiKey.referenceId, name: identity.apiKey.name },
          },
          onStaffHost,
          viewer,
        };
      case AuthType.Session:
        return { credential: { kind: 'session', sessionId: identity.session.session.id }, onStaffHost, viewer };
      default: {
        const unknownIdentity: never = identity;
        return unknownIdentity;
      }
    }
  }

  private async isRevoked(subject: StreamSubject, failures: { consecutive: number }): Promise<boolean> {
    try {
      const identity = await this.rebuildIdentity(subject);
      failures.consecutive = 0;
      if (!identity) return true;
      const viewer = this.viewerOf(identity, subject.onStaffHost);
      const changed =
        viewer.organizationId !== subject.viewer.organizationId ||
        viewer.canReadJobs !== subject.viewer.canReadJobs ||
        viewer.canReadDevices !== subject.viewer.canReadDevices;
      if (changed) this.logger.warn('[SSE] Closing event stream: the scope of the caller changed');
      return changed;
    } catch (error) {
      if (error instanceof HttpException) {
        this.logger.warn(`[SSE] Closing event stream: the credential no longer holds (${getErrorMessage(error)})`);
        return true;
      }
      failures.consecutive += 1;
      const close = failures.consecutive >= STREAM_RECHECK_MAX_CONSECUTIVE_ERRORS;
      this.logger.warn(
        `[SSE] Credential check failed (${failures.consecutive} in a row${close ? ', closing the stream' : ''}): ${getErrorMessage(error)}`,
      );
      return close;
    }
  }

  private async rebuildIdentity({ credential, onStaffHost }: StreamSubject): Promise<IdentityContext | null> {
    const facts = { onStaffHost };
    const common = {
      repo: this.repo,
      rbacResolver: this.rbacResolver,
      operatorAudience: this.operatorAudience,
      logger: {
        warn: (message: string) => this.logger.warn(message),
        error: (message: string) => this.logger.warn(message),
      },
    };
    if (credential.kind === 'api-key') {
      return buildApiKeyIdentityContext(credential.key, { ...common, prisma: this.prisma }, facts);
    }

    const row = await this.repo.findSessionWithUser(credential.sessionId);
    if (!row || row.expiresAt.getTime() <= Date.now()) {
      this.logger.warn('[SSE] Closing event stream: the session is gone or expired');
      return null;
    }
    const session: Session = { session: row, user: row.user };
    if (!sessionHostMatches(session, onStaffHost)) {
      this.logger.warn('[SSE] Closing event stream: the session belongs to the other hostname');
      return null;
    }
    return buildSessionIdentityContext(
      session,
      { ...common, logExpectedError: (message) => this.logger.warn(message) },
      facts,
    );
  }

  private viewerOf(identity: IdentityContext, onStaffHost: boolean): EventViewer {
    let viewer: EventViewer | undefined;
    this.contextService.run({ requestId: randomUUID(), identity, onStaffHost }, () => {
      viewer = resolveDeviceEventViewer(this.contextService);
    });
    if (!viewer) throw new Error('The event viewer was not resolved');
    return viewer;
  }
}
