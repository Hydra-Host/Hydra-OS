import type {
  OrganizationMembershipRole,
  PluginAuditPayload,
  PluginAuthType,
  PluginOperatorPolicy,
  PluginRequestContext,
  PluginRequestEvidence,
} from '@hydrahost/plugin-sdk';
import { ForbiddenException, Inject, Injectable } from '@nestjs/common';

import { AuthType } from '../auth/identity-context';
import { type HubStaffPolicy, STAFF_POLICY } from '../common/authz/staff-policy';
import { ContextService } from '../common/context/context.service';

@Injectable()
export class HostPluginRequestContext implements PluginRequestContext {
  constructor(
    private readonly contextService: ContextService,
    @Inject(STAFF_POLICY) private readonly staffPolicy: HubStaffPolicy,
  ) {}

  get userId(): string {
    return this.contextService.userId;
  }

  get email(): string {
    return this.contextService.email;
  }

  get firstName(): string {
    return this.contextService.user.firstName;
  }

  get lastName(): string {
    return this.contextService.user.lastName;
  }

  get organizationId(): string {
    return this.contextService.organizationId;
  }

  get role(): OrganizationMembershipRole {
    return this.contextService.role;
  }

  get isInstanceOperator(): boolean {
    return this.contextService.isInstanceOperator;
  }

  get authType(): PluginAuthType {
    return this.contextService.requireIdentity.authType === AuthType.ApiKey ? 'api-key' : 'session';
  }

  get requestId(): string | null {
    return this.contextService.requestId ?? null;
  }

  get isStaff(): boolean {
    return this.contextService.isStaff;
  }

  get isOperatorAudience(): boolean {
    return this.contextService.isOperatorAudience;
  }

  get permissions(): ReadonlySet<string> {
    return this.contextService.permissions;
  }

  requirePermission(resource: string, action: string): void {
    this.contextService.requirePermission(resource, action);
  }

  hasPermission(resource: string, action: string): boolean {
    return this.contextService.hasPermission(resource, action);
  }

  requireInstanceOperator(): void {
    this.contextService.requireInstanceOperator();
  }

  requireOperator(policy?: PluginOperatorPolicy): void {
    if (this.isOperatorAudience) {
      return;
    }
    // a bound staff policy replaces the admin organization with the staff rule for a session only:
    // a key is never staff, so the key of an operator client keeps the admin-organization grant
    if (!this.staffPolicy.isBound() || this.authType === 'api-key') {
      const adminOrganizationId = policy?.adminOrganizationId ?? '';
      if (adminOrganizationId !== '' && this.organizationId === adminOrganizationId) {
        return;
      }
    }
    throw new ForbiddenException('This action is restricted to the instance operator');
  }

  requireStaff(): void {
    if (!this.isStaff) {
      throw new ForbiddenException('This action is restricted to staff');
    }
  }

  requireSessionAuth(): void {
    if (this.authType === 'api-key') {
      throw new ForbiddenException(
        'This operation requires a browser session and cannot be performed with an API key.',
      );
    }
  }

  buildAuditPayload(extra: Readonly<Record<string, unknown>> = {}): PluginAuditPayload {
    const { triggeredBy, triggeredByEmail, organizationId } = this.contextService.buildAuditPayload();
    return { triggeredBy, triggeredByEmail, organizationId, requestId: this.requestId, isStaff: this.isStaff, extra };
  }

  requestEvidence(): PluginRequestEvidence {
    const request = this.contextService.requestFields();
    const actor = this.contextService.actorFields();
    return {
      method: request.method,
      path: request.path,
      ipAddress: request.ipAddress,
      userAgent: request.userAgent,
      apiKeyId: actor.apiKeyId,
      apiKeyLabel: actor.apiKeyLabel,
    };
  }
}
