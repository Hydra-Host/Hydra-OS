// Proves: the hub's policy service audits each refusal without the address, caps the volume, and reserves the operator domains.
// Setup: the real service over fake context, event log, SSO repository and logger.
import { HttpException, HttpStatus } from '@nestjs/common';
import {
  EmailDomainPolicyService,
  RESERVED_DOMAINS_REFRESH_MS,
  type EmailRefusal,
} from 'src/auth/email-domain-policy.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { counterAdd } = vi.hoisted(() => ({ counterAdd: vi.fn() }));
vi.mock('@repo/telemetry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@repo/telemetry')>()),
  getTelemetryMeter: () => ({
    createCounter: (name: string) => ({
      add: (value: number, attributes?: Record<string, unknown>) => counterAdd(name, value, attributes),
    }),
  }),
}));

const REFUSAL: EmailRefusal = {
  flow: 'sign-up',
  reason: 'blocked-domain',
  domain: 'euploading.com',
  localPartHash: 'abcdef012345',
};

function build(
  opts: {
    flaggedOrganizationId?: string;
    operatorDomains?: string[];
    userAgent?: string;
    identity?: boolean;
    organizationId?: string;
  } = {},
) {
  const contextService = {
    requestFields: vi.fn(() => ({
      method: 'POST',
      path: '/api/v1/auth/sign-up/request-code',
      ipAddress: '203.0.113.7',
      userAgent: opts.userAgent ?? 'probe-agent/1.0',
    })),
    requestId: 'req-1',
    identity: opts.identity ? {} : undefined,
    userId: 'user-1',
    organizationId: opts.organizationId ?? 'customer-org',
  };
  const eventLog = { recordBestEffort: vi.fn(async (_write: unknown) => {}) };
  const findOperatorOrganizationId = vi.fn(
    async (configuredId: string | null) => configuredId ?? opts.flaggedOrganizationId ?? null,
  );
  const findDomainsOfOrganization = vi.fn(async (_organizationId: string) => opts.operatorDomains ?? []);
  const isProviderOfOrganization = vi.fn(
    async (providerId: string, organizationId: string) => providerId === `sso-of-${organizationId}`,
  );
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new EmailDomainPolicyService(
    contextService as never,
    eventLog as never,
    { findOperatorOrganizationId, findDomainsOfOrganization, isProviderOfOrganization } as never,
    logger as never,
  );
  return { service, eventLog, logger, findOperatorOrganizationId, findDomainsOfOrganization, isProviderOfOrganization };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  counterAdd.mockClear();
});

describe('EmailDomainPolicyService.report', () => {
  it('logs the reason, domain, digest, client address and user agent on one warn line', async () => {
    const { service, logger } = build();

    await service.report(REFUSAL);

    expect(logger.warn).toHaveBeenCalledWith(
      'Refused email address flow=sign-up reason=blocked-domain domain=euploading.com localPartHash=abcdef012345 ' +
        'ip=203.0.113.7 userAgent="probe-agent/1.0" suppressedSinceLastReport=0',
    );
  });

  it('keeps a hostile user agent on one line and cuts it at 200 characters', async () => {
    const { service, logger } = build({ userAgent: `x\nFAKE LOG LINE "quoted"${'a'.repeat(500)}` });

    await service.report(REFUSAL);

    const line = logger.warn.mock.calls[0]?.[0] ?? '';
    expect(line).not.toContain('\n');
    expect(line).toContain('userAgent="x\\nFAKE LOG LINE \\"quoted\\"aaa');
    expect(line.length).toBeLessThan(450);
  });

  it('writes a denied evidence row to the operator organization without the address', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', 'operator-org');
    const { service, eventLog } = build();

    await service.report(REFUSAL);

    expect(eventLog.recordBestEffort).toHaveBeenCalledWith({
      organizationId: 'operator-org',
      tier: 'EVIDENCE',
      durability: 'BEST_EFFORT',
      resource: 'email-address',
      action: 'refused',
      actionKey: 'email-address.refused',
      actorType: 'UI',
      actorId: null,
      method: 'POST',
      path: '/api/v1/auth/sign-up/request-code',
      ipAddress: '203.0.113.7',
      userAgent: 'probe-agent/1.0',
      targetLabel: 'euploading.com',
      outcome: 'DENIED',
      errorCode: 'blocked-domain',
      requestId: 'req-1',
      metadata: {
        flow: 'sign-up',
        reason: 'blocked-domain',
        domain: 'euploading.com',
        localPartHash: 'abcdef012345',
        userAgent: 'probe-agent/1.0',
      },
    });
  });

  it('names the signed in actor of an invitation refusal', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', 'operator-org');
    const { service, eventLog } = build({ identity: true });

    await service.report({ ...REFUSAL, flow: 'invitation' });

    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'user-1' }));
  });

  it('writes the row to the flagged operator organization when no id is configured', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', '');
    const { service, eventLog } = build({ flaggedOrganizationId: 'flagged-org' });
    await service.refresh();

    await service.report(REFUSAL);

    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'flagged-org' }));
  });

  it('writes only the log line when the install has no operator organization at all', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', '');
    const { service, eventLog, logger } = build();
    await service.refresh();

    await service.report(REFUSAL);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(eventLog.recordBestEffort).not.toHaveBeenCalled();
  });

  it('stops logging and writing rows for a repeated refusal, then reports the dropped count', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', 'operator-org');
    vi.useFakeTimers();
    const { service, eventLog, logger } = build();

    for (let attempt = 0; attempt < 40; attempt += 1) await service.report(REFUSAL);

    expect(logger.warn).toHaveBeenCalledTimes(5);
    expect(eventLog.recordBestEffort).toHaveBeenCalledTimes(5);
    expect(counterAdd).toHaveBeenCalledTimes(40);
    expect(counterAdd).toHaveBeenCalledWith('brokkr.email_address.refused', 1, {
      flow: 'sign-up',
      reason: 'blocked-domain',
    });

    vi.advanceTimersByTime(60_000);
    await service.report(REFUSAL);

    expect(logger.warn).toHaveBeenLastCalledWith(expect.stringContaining('suppressedSinceLastReport=35'));
  });
});

describe('EmailDomainPolicyService.assertAllowed', () => {
  it('passes an address no list names', async () => {
    const { service, logger } = build();

    await expect(service.assertAllowed('ada@example.com', 'invitation')).resolves.toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([['probe@euploading.com'], ['probe@mailinator.com'], ['probe@[10.0.0.1]'], [undefined]])(
    'refuses %j with one 400 and message',
    async (email) => {
      const { service } = build();

      const error: unknown = await service.assertAllowed(email, 'invitation').catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(HttpException);
      expect(error).toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        message: 'This email address cannot be used to register. Contact support.',
      });
    },
  );

  it('reads the block and allow lists from the environment', async () => {
    vi.stubEnv('BLOCKED_EMAIL_DOMAINS', 'evil.example, partner.example');
    vi.stubEnv('ALLOWED_EMAIL_DOMAINS', 'partner.example');
    vi.stubEnv('SIGNUP_BLOCK_DISPOSABLE_EMAIL', 'false');
    const { service } = build();

    expect(service.isAllowed('ada@mail.evil.example')).toBe(false);
    expect(service.isAllowed('ada@partner.example')).toBe(true);
    expect(service.isAllowed('ada@mailinator.com')).toBe(true);
    expect(service.isAllowed('ada@euploading.com')).toBe(false);
  });
});

describe('EmailDomainPolicyService.refuses', () => {
  it('answers false for an address no list names, without a count or a log line', async () => {
    const { service, logger } = build();

    await expect(service.refuses('ada@example.com', 'lead')).resolves.toBe(false);
    expect(counterAdd).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('answers true for a refused address and reports it to the counter, the log and the evidence row', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', 'operator-org');
    const { service, logger, eventLog } = build();

    await expect(service.refuses('probe@mailinator.com', 'lead')).resolves.toBe(true);

    expect(counterAdd).toHaveBeenCalledWith('brokkr.email_address.refused', 1, {
      flow: 'lead',
      reason: 'disposable-domain',
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('flow=lead'));
    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        errorCode: 'disposable-domain',
        metadata: expect.objectContaining({ flow: 'lead' }),
      }),
    );
  });
});

describe('the operator organization and its reserved domains', () => {
  beforeEach(() => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', 'operator-org');
  });

  it('reserves the SSO domains of the operator organization once the hub has started', async () => {
    const { service, findDomainsOfOrganization } = build({ operatorDomains: ['Operator.Example'] });
    expect(service.isAllowed('staff@operator.example')).toBe(true);

    await service.onApplicationBootstrap();
    service.onModuleDestroy();

    expect(findDomainsOfOrganization).toHaveBeenCalledWith('operator-org');
    expect(service.evaluate('staff@operator.example').reason).toBe('reserved-domain');
    expect(service.evaluate('staff@eu.operator.example').reason).toBe('reserved-domain');
    expect(service.isAllowed('staff@notoperator.example')).toBe(true);
  });

  it('does not let the allow list open a reserved domain', async () => {
    vi.stubEnv('ALLOWED_EMAIL_DOMAINS', 'operator.example');
    const { service } = build({ operatorDomains: ['operator.example'] });

    await service.refresh();

    expect(service.evaluate('staff@operator.example').reason).toBe('reserved-domain');
  });

  it('lets only a caller that says so pass a reserved address, and never a blocked one', async () => {
    const { service } = build({ operatorDomains: ['operator.example'] });
    await service.refresh();

    await expect(service.assertAllowed('staff@operator.example', 'invitation')).rejects.toBeInstanceOf(HttpException);
    await expect(
      service.assertAllowed('staff@operator.example', 'invitation', { allowReserved: true }),
    ).resolves.toBeUndefined();
    await expect(
      service.assertAllowed('probe@euploading.com', 'invitation', { allowReserved: true }),
    ).rejects.toBeInstanceOf(HttpException);
  });

  it('keeps the last list when the read fails', async () => {
    const { service, findDomainsOfOrganization, logger } = build({ operatorDomains: ['operator.example'] });
    await service.refresh();
    findDomainsOfOrganization.mockRejectedValueOnce(new Error('database is down'));

    await service.refresh();

    expect(service.evaluate('staff@operator.example').reason).toBe('reserved-domain');
    expect(logger.error).toHaveBeenCalledWith(
      'Could not read the operator SSO domains for the email domain policy: database is down',
    );
  });

  it('keeps the last operator organization when its lookup fails, and names that step', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', '');
    const { service, findOperatorOrganizationId, findDomainsOfOrganization, logger } = build({
      flaggedOrganizationId: 'flagged-org',
      operatorDomains: ['operator.example'],
    });
    await service.refresh();
    findDomainsOfOrganization.mockClear();
    findOperatorOrganizationId.mockRejectedValueOnce(new Error('connection lost'));

    await service.refresh();

    expect(logger.error).toHaveBeenCalledWith(
      'Could not read the operator organization for the email domain policy: connection lost',
    );
    expect(findDomainsOfOrganization).not.toHaveBeenCalled();
    expect(await service.isOperatorSsoProvider('sso-of-flagged-org')).toBe(true);
    expect(service.evaluate('staff@operator.example').reason).toBe('reserved-domain');
  });

  it('uses only the configured list when RESERVED_EMAIL_DOMAINS is set, and starts no timer', async () => {
    vi.useFakeTimers();
    vi.stubEnv('RESERVED_EMAIL_DOMAINS', 'staff.example');
    const { service, findDomainsOfOrganization, findOperatorOrganizationId } = build({
      operatorDomains: ['operator.example'],
    });

    await service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(RESERVED_DOMAINS_REFRESH_MS * 2);

    expect(findDomainsOfOrganization).not.toHaveBeenCalled();
    expect(findOperatorOrganizationId).toHaveBeenCalledTimes(1);
    expect(service.evaluate('ada@staff.example').reason).toBe('reserved-domain');
    expect(service.isAllowed('staff@operator.example')).toBe(true);
  });

  describe.each([
    ['named by HYDRAOS_OPERATOR_ORG_ID with no designation flag', 'operator-org', undefined, 'operator-org'],
    ['named by the designation flag with no id configured', '', 'flagged-org', 'flagged-org'],
  ])('an operator organization %s', (_name, configuredId, flaggedOrganizationId, resolvedId) => {
    beforeEach(() => {
      vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', configuredId);
    });

    it('is the one organization for the reserved list, the SSO exemption, invitations and the audit row', async () => {
      const { service, eventLog, findDomainsOfOrganization } = build({
        flaggedOrganizationId,
        operatorDomains: ['operator.example'],
        organizationId: resolvedId,
      });
      await service.refresh();

      expect(findDomainsOfOrganization).toHaveBeenCalledWith(resolvedId);
      expect(await service.isOperatorSsoProvider(`sso-of-${resolvedId}`)).toBe(true);
      expect(await service.isOperatorSsoProvider('sso-of-customer-org')).toBe(false);
      await expect(service.assertInvitable('staff@operator.example')).resolves.toBeUndefined();

      await service.assertInvitable('probe@euploading.com').catch(() => undefined);
      expect(eventLog.recordBestEffort).toHaveBeenCalledWith(expect.objectContaining({ organizationId: resolvedId }));
    });

    it('refuses an invitation to a reserved address from any other organization', async () => {
      const { service } = build({
        flaggedOrganizationId,
        operatorDomains: ['operator.example'],
        organizationId: 'customer-org',
      });
      await service.refresh();

      await expect(service.assertInvitable('staff@operator.example')).rejects.toBeInstanceOf(HttpException);
    });
  });

  it('exempts no provider and no inviter when the install has no operator organization', async () => {
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', '');
    vi.stubEnv('RESERVED_EMAIL_DOMAINS', 'staff.example');
    const { service, isProviderOfOrganization } = build();
    await service.refresh();

    expect(await service.isOperatorSsoProvider('sso-of-customer-org')).toBe(false);
    expect(isProviderOfOrganization).not.toHaveBeenCalled();
    await expect(service.assertInvitable('ada@staff.example')).rejects.toBeInstanceOf(HttpException);
  });

  describe('the timed re-read', () => {
    it('reserves a domain the operator adds while the hub runs, and says so once', async () => {
      vi.useFakeTimers();
      const { service, findDomainsOfOrganization, logger } = build({ operatorDomains: [] });
      await service.onApplicationBootstrap();
      findDomainsOfOrganization.mockResolvedValue(['late.example']);

      await vi.advanceTimersByTimeAsync(RESERVED_DOMAINS_REFRESH_MS);
      await vi.advanceTimersByTimeAsync(RESERVED_DOMAINS_REFRESH_MS);
      service.onModuleDestroy();

      expect(service.evaluate('staff@late.example').reason).toBe('reserved-domain');
      expect(
        logger.log.mock.calls.filter(([line]) => line === 'Reserved email domains are now: late.example'),
      ).toHaveLength(1);
    });

    it('picks up an operator organization that is flagged after the hub started', async () => {
      vi.useFakeTimers();
      vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', '');
      const { service, findOperatorOrganizationId } = build({ operatorDomains: ['operator.example'] });
      await service.onApplicationBootstrap();
      expect(service.isAllowed('staff@operator.example')).toBe(true);
      findOperatorOrganizationId.mockResolvedValue('flagged-org');

      await vi.advanceTimersByTimeAsync(RESERVED_DOMAINS_REFRESH_MS);
      service.onModuleDestroy();

      expect(service.evaluate('staff@operator.example').reason).toBe('reserved-domain');
    });

    it('keeps resolving the operator organization when the reserved list is configured and no id is', async () => {
      vi.useFakeTimers();
      vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', '');
      vi.stubEnv('RESERVED_EMAIL_DOMAINS', 'staff.example');
      const { service, eventLog, findOperatorOrganizationId, findDomainsOfOrganization } = build({
        organizationId: 'flagged-org',
        operatorDomains: ['operator.example'],
      });
      await service.onApplicationBootstrap();
      expect(await service.isOperatorSsoProvider('sso-of-flagged-org')).toBe(false);
      await expect(service.assertInvitable('ada@staff.example')).rejects.toBeInstanceOf(HttpException);
      expect(eventLog.recordBestEffort).not.toHaveBeenCalled();
      findOperatorOrganizationId.mockResolvedValue('flagged-org');

      await vi.advanceTimersByTimeAsync(RESERVED_DOMAINS_REFRESH_MS);
      service.onModuleDestroy();

      expect(findOperatorOrganizationId).toHaveBeenCalledTimes(2);
      expect(findDomainsOfOrganization).not.toHaveBeenCalled();
      expect(service.evaluate('ada@staff.example').reason).toBe('reserved-domain');
      expect(service.isAllowed('staff@operator.example')).toBe(true);
      expect(await service.isOperatorSsoProvider('sso-of-flagged-org')).toBe(true);
      await expect(service.assertInvitable('ada@staff.example')).resolves.toBeUndefined();

      await service.report(REFUSAL);
      expect(eventLog.recordBestEffort).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'flagged-org' }));
    });

    it('stops reading after the module is destroyed', async () => {
      vi.useFakeTimers();
      const { service, findDomainsOfOrganization } = build();
      await service.onApplicationBootstrap();
      service.onModuleDestroy();
      findDomainsOfOrganization.mockClear();

      await vi.advanceTimersByTimeAsync(RESERVED_DOMAINS_REFRESH_MS * 3);

      expect(findDomainsOfOrganization).not.toHaveBeenCalled();
    });

    it('starts with the seed domain when the first read fails, and picks the rest up on the next tick', async () => {
      vi.useFakeTimers();
      vi.stubEnv('HYDRAOS_BOOTSTRAP_SSO_DOMAIN', 'seed.example');
      const { service, findDomainsOfOrganization, logger } = build({ operatorDomains: ['operator.example'] });
      findDomainsOfOrganization.mockRejectedValueOnce(new Error('database is down'));

      await service.onApplicationBootstrap();

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('database is down'));
      expect(service.evaluate('staff@seed.example').reason).toBe('reserved-domain');
      expect(service.isAllowed('staff@operator.example')).toBe(true);

      await vi.advanceTimersByTimeAsync(RESERVED_DOMAINS_REFRESH_MS);
      service.onModuleDestroy();

      expect(service.evaluate('staff@operator.example').reason).toBe('reserved-domain');
    });
  });

  it('keys the digest of the local part with the auth secret', () => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'secret-one');
    const first = build().service.evaluate('probe@euploading.com').localPartHash;
    vi.stubEnv('BETTER_AUTH_SECRET', 'secret-two');
    const second = build().service.evaluate('probe@euploading.com').localPartHash;

    expect(first).toMatch(/^[0-9a-f]{12}$/);
    expect(second).toMatch(/^[0-9a-f]{12}$/);
    expect(first).not.toBe(second);
  });
});
