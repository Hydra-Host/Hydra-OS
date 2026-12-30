import {
  HttpException,
  HttpStatus,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  createEmailDomainPolicy,
  EMAIL_NOT_ALLOWED_MESSAGE,
  type EmailDomainPolicy,
  type EmailDomainVerdict,
  type EmailRejectedEvent,
} from '@repo/auth';
import { RequestSource } from '@repo/database';
import { getTelemetryMeter } from '@repo/telemetry';
import { operatorOrgId } from 'src/common/bootstrap/operator-env';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { EventLogService } from 'src/event-log/event-log.service';
import { LoggerService } from 'src/logger/logger.service';
import { OrganizationSsoRepository } from 'src/organizations/sso/organization-sso.repository';
import { resolveEmailDomainPolicyConfig } from './email-domain-policy.config';
import { RefusalReportLimiter } from './refusal-report-limiter';

export type EmailRefusal = Omit<EmailRejectedEvent, 'flow'> & {
  flow: EmailRejectedEvent['flow'] | 'invitation' | 'lead';
};

const MAX_LOGGED_USER_AGENT_LENGTH = 200;
export const RESERVED_DOMAINS_REFRESH_MS = 5 * 60_000;

@Injectable()
export class EmailDomainPolicyService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly config = resolveEmailDomainPolicyConfig();
  private readonly configuredOperatorOrganizationId = operatorOrgId(process.env) ?? null;
  // One resolved id for reserving, exempting, inviting and auditing. The managed edition never sets the
  // designation flag, so the configured id comes first and the flagged organization only stands in for it.
  private operatorOrganizationId: string | null = this.configuredOperatorOrganizationId;
  private policy: EmailDomainPolicy = createEmailDomainPolicy(this.config);
  private readonly limiter = new RefusalReportLimiter();
  private refreshTimer: NodeJS.Timeout | null = null;
  private readonly refusals = getTelemetryMeter('brokkr-hub').createCounter('brokkr.email_address.refused', {
    description: 'Email addresses refused by the email domain policy, by flow and reason',
  });

  constructor(
    private readonly contextService: ContextService,
    private readonly eventLog: EventLogService,
    private readonly ssoProviders: OrganizationSsoRepository,
    @Logger(EmailDomainPolicyService.name) private readonly logger: LoggerService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.refresh();
    this.logger.log(this.describe());
    if (this.configuredOperatorOrganizationId && !this.config.deriveReservedDomains) return;
    // The operator can add or change its SSO provider while the hub runs, so the derived facts are read again.
    this.refreshTimer = setInterval(() => void this.refresh(), RESERVED_DOMAINS_REFRESH_MS);
    this.refreshTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
  }

  /** A failed read keeps the last facts, so a database blip never opens a reserved domain. */
  async refresh(): Promise<void> {
    let reading = 'operator organization';
    try {
      this.operatorOrganizationId = await this.ssoProviders.findOperatorOrganizationId(
        this.configuredOperatorOrganizationId,
      );
      if (!this.config.deriveReservedDomains) return;
      reading = 'operator SSO domains';
      const operatorDomains = this.operatorOrganizationId
        ? await this.ssoProviders.findDomainsOfOrganization(this.operatorOrganizationId)
        : [];
      const next = createEmailDomainPolicy({
        ...this.config,
        reservedDomains: [...this.config.reservedDomains, ...operatorDomains],
      });
      const changed = next.reservedDomains.join() !== this.policy.reservedDomains.join();
      this.policy = next;
      if (changed) this.logger.log(`Reserved email domains are now: ${next.reservedDomains.join(', ') || 'none'}`);
    } catch (error) {
      this.logger.error(`Could not read the ${reading} for the email domain policy: ${getErrorMessage(error)}`);
    }
  }

  evaluate(email: unknown): EmailDomainVerdict {
    return this.policy.evaluate(email);
  }

  isAllowed(email: unknown): boolean {
    return this.policy.evaluate(email).allowed;
  }

  async isOperatorSsoProvider(providerId: string): Promise<boolean> {
    const operatorOrganizationId = this.operatorOrganizationId;
    return operatorOrganizationId !== null
      ? this.ssoProviders.isProviderOfOrganization(providerId, operatorOrganizationId)
      : false;
  }

  /** Only the operator organization invites an address on its own domains; that invitee joins through the operator SSO. */
  assertInvitable(email: unknown): Promise<void> {
    const byOperator =
      this.operatorOrganizationId !== null && this.contextService.organizationId === this.operatorOrganizationId;
    return this.assertAllowed(email, 'invitation', { allowReserved: byOperator });
  }

  /** For hub flows that mail or attach an address outside better-auth. Same wording as the sign-up refusal. */
  async assertAllowed(
    email: unknown,
    flow: EmailRefusal['flow'],
    options: { allowReserved?: boolean } = {},
  ): Promise<void> {
    if (await this.refuses(email, flow, options)) {
      throw new HttpException(EMAIL_NOT_ALLOWED_MESSAGE, HttpStatus.BAD_REQUEST);
    }
  }

  /** Reports each refusal, and answers whether the address is refused. */
  async refuses(
    email: unknown,
    flow: EmailRefusal['flow'],
    options: { allowReserved?: boolean } = {},
  ): Promise<boolean> {
    const verdict = this.policy.evaluate(email);
    if (verdict.reason === null) return false;
    if (verdict.reason === 'reserved-domain' && options.allowReserved) return false;
    await this.report({ flow, reason: verdict.reason, domain: verdict.domain, localPartHash: verdict.localPartHash });
    return true;
  }

  /** The counter sees every refusal. The log line and the event row are rate limited, and neither can throw. */
  async report(refusal: EmailRefusal): Promise<void> {
    this.refusals.add(1, { flow: refusal.flow, reason: refusal.reason });
    const request = this.contextService.requestFields();
    const dropped = this.limiter.admit(`${refusal.reason}|${refusal.domain ?? ''}|${request.ipAddress ?? ''}`);
    if (dropped === null) return;
    // The user agent is attacker text: JSON quoting keeps it on one log line.
    const userAgent = JSON.stringify((request.userAgent ?? '').slice(0, MAX_LOGGED_USER_AGENT_LENGTH));
    this.logger.warn(
      `Refused email address flow=${refusal.flow} reason=${refusal.reason} domain=${refusal.domain ?? 'unparsable'} ` +
        `localPartHash=${refusal.localPartHash ?? 'none'} ip=${request.ipAddress ?? 'unknown'} userAgent=${userAgent} ` +
        `suppressedSinceLastReport=${dropped}`,
    );
    // A visitor has no organization, so the row goes to the operator's log; with no operator organization only the log line exists.
    const organizationId = this.operatorOrganizationId;
    if (!organizationId) return;
    await this.eventLog.recordBestEffort({
      organizationId,
      tier: 'EVIDENCE',
      durability: 'BEST_EFFORT',
      resource: 'email-address',
      action: 'refused',
      actionKey: 'email-address.refused',
      actorType: RequestSource.UI,
      actorId: this.contextService.identity ? this.contextService.userId : null,
      ...request,
      targetLabel: refusal.domain,
      outcome: 'DENIED',
      errorCode: refusal.reason,
      requestId: this.contextService.requestId ?? null,
      metadata: {
        flow: refusal.flow,
        reason: refusal.reason,
        domain: refusal.domain,
        localPartHash: refusal.localPartHash,
        userAgent: request.userAgent?.slice(0, MAX_LOGGED_USER_AGENT_LENGTH) ?? null,
      },
    });
  }

  private describe(): string {
    const { blockedDomains, allowedDomains, reservedDomains, blockDisposable } = this.policy;
    return (
      `Email domain policy: ${blockedDomains.length} blocked, ${allowedDomains.length} allowed, ` +
      `reserved ${reservedDomains.join(', ') || 'none'}, disposable providers ${blockDisposable ? 'refused' : 'accepted'}`
    );
  }
}
