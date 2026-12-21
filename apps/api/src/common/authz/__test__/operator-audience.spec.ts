// proves the operator audience rule: the instance operator organization, or a candidate the staff policy accepts
import { describe, expect, it, vi } from 'vitest';

import {
  apiKeyAudienceFacts,
  type AudienceFacts,
  isOperatorAudienceFor,
  isStaffFor,
  NO_SESSION_FACTS,
  OperatorAudienceService,
  pinnedStaffOrganizationId,
  resolvesOperatorScopeFor,
  sessionAudienceFacts,
  sessionFactsOf,
  staffCandidateFrom,
} from '../operator-audience';
import { DesignationOperatorPolicy } from '../operator-policy';
import { NoStaffPolicy, type StaffCandidate, type StaffPolicy } from '../staff-policy';

const sessionStart = new Date('2026-11-01T00:00:00Z');
const operatorPolicy = new DesignationOperatorPolicy();

function facts(overrides: Partial<AudienceFacts> = {}): AudienceFacts {
  return {
    organization: { id: 'org-tenant', isInstanceOperator: false },
    userId: 'user-1',
    authType: 'session',
    sessionProviderId: null,
    sessionCreatedAt: sessionStart,
    onStaffHost: false,
    staffRoleQualifies: true,
    ...overrides,
  };
}

function staffWhen(accept: (candidate: StaffCandidate) => boolean): StaffPolicy {
  return { staffOrganizationId: () => 'staff-org', isStaff: accept };
}

describe('operator audience', () => {
  it('builds the closed candidate from the facts', () => {
    expect(staffCandidateFrom(facts())).toEqual({
      userId: 'user-1',
      memberOrganizationIds: ['org-tenant'],
      authType: 'session',
      sessionProviderId: null,
      sessionCreatedAt: sessionStart,
      onStaffHost: false,
      staffKey: false,
    });
  });

  it('maps a stamped session to its provider and its start time', () => {
    expect(sessionFactsOf({ createdAt: sessionStart, ssoProviderId: 'org-staff' })).toEqual({
      sessionProviderId: 'org-staff',
      sessionCreatedAt: sessionStart,
    });
  });

  it('maps a session with no stamp to a null provider', () => {
    const unstamped = { sessionProviderId: null, sessionCreatedAt: sessionStart };

    expect(sessionFactsOf({ createdAt: sessionStart })).toEqual(unstamped);
    expect(sessionFactsOf({ createdAt: sessionStart, ssoProviderId: null })).toEqual(unstamped);
  });

  it('has no session facts for an API key', () => {
    expect(NO_SESSION_FACTS).toEqual({ sessionProviderId: null, sessionCreatedAt: null });
    expect(Object.isFrozen(NO_SESSION_FACTS)).toBe(true);
  });

  it('passes the session provider to the candidate and keeps the staff key closed', () => {
    expect(staffCandidateFrom(facts({ sessionProviderId: 'org-staff' }))).toMatchObject({
      sessionProviderId: 'org-staff',
      staffKey: false,
      memberOrganizationIds: ['org-tenant'],
    });
  });

  it('passes the staff hostname fact to the candidate and keeps the staff key closed', () => {
    expect(staffCandidateFrom(facts({ onStaffHost: true }))).toMatchObject({ onStaffHost: true, staffKey: false });
    expect(staffCandidateFrom(facts({ onStaffHost: false }))).toMatchObject({ onStaffHost: false, staffKey: false });
  });

  it('gives a staff policy the hostname of the request', () => {
    const staffPolicy: StaffPolicy = { staffOrganizationId: () => null, isStaff: (candidate) => candidate.onStaffHost };
    const apiKeyOnStaffHost = facts({ authType: 'api-key', sessionCreatedAt: null, onStaffHost: true });

    expect(isStaffFor(staffPolicy, facts({ onStaffHost: true }))).toBe(true);
    expect(isStaffFor(staffPolicy, facts())).toBe(false);
    expect(isStaffFor(staffPolicy, apiKeyOnStaffHost)).toBe(true);
  });

  it('gives a staff policy what it needs for a provider rule and an age cap', () => {
    const now = new Date('2026-11-01T00:10:00Z');
    const staffPolicy = staffWhen(
      (candidate) =>
        candidate.sessionProviderId === 'org-staff' &&
        candidate.sessionCreatedAt !== null &&
        now.getTime() - candidate.sessionCreatedAt.getTime() < 15 * 60 * 1000,
    );
    const staleSession = facts({ sessionProviderId: 'org-staff', sessionCreatedAt: new Date('2026-10-31T00:00:00Z') });

    expect(isStaffFor(staffPolicy, facts({ sessionProviderId: 'org-staff' }))).toBe(true);
    expect(isStaffFor(staffPolicy, facts())).toBe(false);
    expect(isStaffFor(staffPolicy, staleSession)).toBe(false);
    expect(isStaffFor(staffPolicy, facts({ authType: 'api-key', ...NO_SESSION_FACTS }))).toBe(false);
  });

  it('is not staff when the role does not qualify, even when the staff policy accepts the candidate', () => {
    const staffPolicy = staffWhen(() => true);
    const keylessRole = facts({ staffRoleQualifies: false });

    expect(isStaffFor(staffPolicy, keylessRole)).toBe(false);
    expect(isOperatorAudienceFor(operatorPolicy, staffPolicy, keylessRole)).toBe(false);
    expect(new OperatorAudienceService(operatorPolicy, staffPolicy).isStaff(keylessRole)).toBe(false);
  });

  it('is staff only when the policy accepts the candidate and the role qualifies', () => {
    expect(isStaffFor(staffWhen(() => true), facts({ staffRoleQualifies: true }))).toBe(true);
    expect(isStaffFor(staffWhen(() => false), facts({ staffRoleQualifies: true }))).toBe(false);
  });

  it('keeps the instance operator organization in the operator audience whatever the staff role is', () => {
    const operatorFacts = facts({
      organization: { id: 'org-operator', isInstanceOperator: true },
      staffRoleQualifies: false,
    });

    expect(isOperatorAudienceFor(operatorPolicy, staffWhen(() => true), operatorFacts)).toBe(true);
  });

  it('resolves no operator scope for a staff session whose role does not qualify', () => {
    const keylessSession = facts({
      organization: { id: 'staff-org', isInstanceOperator: false },
      staffRoleQualifies: false,
    });

    expect(resolvesOperatorScopeFor(operatorPolicy, staffWhen(() => true), keylessSession, true)).toBe(false);
  });

  it('is false for a tenant organization with no staff policy', () => {
    expect(isStaffFor(new NoStaffPolicy(), facts())).toBe(false);
    expect(isOperatorAudienceFor(operatorPolicy, new NoStaffPolicy(), facts())).toBe(false);
  });

  it('is true for the instance operator organization', () => {
    const operatorFacts = facts({ organization: { id: 'org-operator', isInstanceOperator: true } });

    expect(isOperatorAudienceFor(operatorPolicy, new NoStaffPolicy(), operatorFacts)).toBe(true);
  });

  it('is true when the staff policy accepts the candidate', () => {
    const staffPolicy = staffWhen((candidate) => candidate.userId === 'user-1');

    expect(isStaffFor(staffPolicy, facts())).toBe(true);
    expect(isOperatorAudienceFor(operatorPolicy, staffPolicy, facts())).toBe(true);
  });

  it('is false for an API key with no session when the staff policy needs a session', () => {
    const staffPolicy = staffWhen((candidate) => candidate.sessionCreatedAt !== null);
    const apiKeyFacts = facts({ authType: 'api-key', sessionCreatedAt: null });

    expect(isStaffFor(staffPolicy, apiKeyFacts)).toBe(false);
    expect(isOperatorAudienceFor(operatorPolicy, staffPolicy, apiKeyFacts)).toBe(false);
  });

  it('builds the facts of a session from the organization, the user, the session and the hostname', () => {
    const organization = { id: 'org-staff', isInstanceOperator: false };
    const session = { sessionProviderId: 'org-org-staff', sessionCreatedAt: sessionStart };

    expect(sessionAudienceFacts(organization, 'user-1', session, { onStaffHost: true, staffRoleQualifies: true })).toEqual({
      organization,
      userId: 'user-1',
      authType: 'session',
      sessionProviderId: 'org-org-staff',
      sessionCreatedAt: sessionStart,
      onStaffHost: true,
      staffRoleQualifies: true,
    });
    expect(sessionAudienceFacts(organization, 'user-1', session, { onStaffHost: true, staffRoleQualifies: false }).staffRoleQualifies).toBe(false);
  });

  it('builds the facts of an API key with no session and the hostname of the request', () => {
    const organization = { id: 'org-staff', isInstanceOperator: false };

    expect(apiKeyAudienceFacts(organization, 'user-1', true)).toEqual({
      organization,
      userId: 'user-1',
      authType: 'api-key',
      ...NO_SESSION_FACTS,
      onStaffHost: true,
      staffRoleQualifies: false,
    });
    expect(apiKeyAudienceFacts(organization, 'user-1', false).onStaffHost).toBe(false);
  });

  it('answers through the injected operator and staff policies', () => {
    const service = new OperatorAudienceService(
      operatorPolicy,
      staffWhen((candidate) => candidate.userId === 'staff-user'),
    );

    expect(service.isStaff(facts({ userId: 'staff-user' }))).toBe(true);
    expect(service.isOperatorAudience(facts({ userId: 'staff-user' }))).toBe(true);
    expect(service.isOperatorAudience(facts())).toBe(false);
  });

  it('resolves operator scope for a granted key of the staff organization and keeps the key outside the audience', () => {
    const staffPolicy = staffWhen(() => false);
    const staffKey = apiKeyAudienceFacts({ id: 'staff-org', isInstanceOperator: false }, 'user-1', false);

    expect(resolvesOperatorScopeFor(operatorPolicy, staffPolicy, staffKey, true)).toBe(true);
    expect(isOperatorAudienceFor(operatorPolicy, staffPolicy, staffKey)).toBe(false);
    expect(new OperatorAudienceService(operatorPolicy, staffPolicy).resolvesOperatorScope(staffKey, true)).toBe(true);
  });

  it('resolves no operator scope for a key of the staff organization that has no grant', () => {
    const staffPolicy = staffWhen(() => false);
    const staffKey = apiKeyAudienceFacts({ id: 'staff-org', isInstanceOperator: false }, 'user-1', true);

    expect(resolvesOperatorScopeFor(operatorPolicy, staffPolicy, staffKey, false)).toBe(false);
    expect(new OperatorAudienceService(operatorPolicy, staffPolicy).resolvesOperatorScope(staffKey, false)).toBe(false);
  });

  it('resolves no operator scope for a session of the staff organization that the staff policy refuses', () => {
    const staffSession = facts({ organization: { id: 'staff-org', isInstanceOperator: false } });

    expect(resolvesOperatorScopeFor(operatorPolicy, staffWhen(() => false), staffSession, true)).toBe(false);
  });

  it.each([true, false])('resolves no operator scope for a key of another organization with the grant %s', (granted) => {
    const tenantKey = apiKeyAudienceFacts({ id: 'org-tenant', isInstanceOperator: false }, 'user-1', true);

    expect(resolvesOperatorScopeFor(operatorPolicy, staffWhen(() => false), tenantKey, granted)).toBe(false);
  });

  it.each([
    ['no staff policy', new NoStaffPolicy(), 'staff-org'],
    ['a staff policy with an empty organization id', { staffOrganizationId: () => '', isStaff: () => false }, ''],
  ])('resolves no operator scope for a key with %s', (_, staffPolicy, organizationId) => {
    const key = apiKeyAudienceFacts({ id: organizationId, isInstanceOperator: false }, 'user-1', true);

    expect(resolvesOperatorScopeFor(operatorPolicy, staffPolicy, key, true)).toBe(false);
  });

  it('resolves operator scope for each caller in the operator audience, whatever the grant is', () => {
    const operatorKey = apiKeyAudienceFacts({ id: 'org-operator', isInstanceOperator: true }, 'user-1', false);
    const staffPolicy = staffWhen((candidate) => candidate.userId === 'user-1');

    expect(resolvesOperatorScopeFor(operatorPolicy, new NoStaffPolicy(), operatorKey, false)).toBe(true);
    expect(resolvesOperatorScopeFor(operatorPolicy, staffPolicy, facts(), false)).toBe(true);
    expect(resolvesOperatorScopeFor(operatorPolicy, new NoStaffPolicy(), facts(), true)).toBe(false);
  });

  describe('staffRoleQualifies', () => {
    const policy: StaffPolicy = { staffOrganizationId: () => 'staff-org', isStaff: () => true };
    const service = new OperatorAudienceService(operatorPolicy, policy);

    function resolver(holds: boolean) {
      const holdsOperatorScope = vi.fn().mockResolvedValue(holds);
      return { holdsOperatorScope };
    }

    it('reads the role of a member of the staff organization on the staff hostname', async () => {
      const qualifying = resolver(true);
      const keyless = resolver(false);

      await expect(service.staffRoleQualifies(qualifying, 'staff-org', 'role-1', true)).resolves.toBe(true);
      await expect(service.staffRoleQualifies(keyless, 'staff-org', 'role-1', true)).resolves.toBe(false);
      expect(qualifying.holdsOperatorScope).toHaveBeenCalledWith('role-1');
    });

    it.each([
      ['another organization on the staff hostname', 'org-tenant', true],
      ['the staff organization off the staff hostname', 'staff-org', false],
    ])('does not qualify and does not read the role for %s', async (_, organizationId, onStaffHost) => {
      const rbac = resolver(true);

      await expect(service.staffRoleQualifies(rbac, organizationId, 'role-1', onStaffHost)).resolves.toBe(false);
      expect(rbac.holdsOperatorScope).not.toHaveBeenCalled();
    });

    it('does not qualify when no staff organization is set', async () => {
      const rbac = resolver(true);
      const none = new OperatorAudienceService(operatorPolicy, new NoStaffPolicy());

      await expect(none.staffRoleQualifies(rbac, 'staff-org', 'role-1', true)).resolves.toBe(false);
      expect(rbac.holdsOperatorScope).not.toHaveBeenCalled();
    });

    it('rejects when the role read fails, so the request fails closed', async () => {
      const failing = { holdsOperatorScope: vi.fn().mockRejectedValue(new Error('db down')) };

      await expect(service.staffRoleQualifies(failing, 'staff-org', 'role-1', true)).rejects.toThrow('db down');
    });
  });

  it('names the staff organization only on the staff hostname', () => {
    const policy: StaffPolicy = { staffOrganizationId: () => 'staff-org', isStaff: () => false };

    expect(pinnedStaffOrganizationId(policy, true)).toBe('staff-org');
    expect(pinnedStaffOrganizationId(policy, false)).toBeNull();
    expect(pinnedStaffOrganizationId(new NoStaffPolicy(), true)).toBeNull();
    expect(new OperatorAudienceService(operatorPolicy, policy).pinnedStaffOrganizationId(true)).toBe('staff-org');
    expect(new OperatorAudienceService(operatorPolicy, policy).pinnedStaffOrganizationId(false)).toBeNull();
  });
});
