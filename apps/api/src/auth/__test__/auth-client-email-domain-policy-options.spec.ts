// Proves: the hub hands the auth package the operator-provider exemption of the email domain policy unchanged.
// Setup: a stub policy whose isOperatorSsoProvider answers for one provider id.
import { buildEmailDomainPolicyOptions } from 'src/auth/auth-client.module';
import { describe, expect, it, vi } from 'vitest';

function build() {
  const isOperatorSsoProvider = vi.fn(async (providerId: string) => providerId === 'operator-sso');
  const evaluate = vi.fn(() => ({ allowed: true as const }));
  const report = vi.fn();
  const options = buildEmailDomainPolicyOptions({
    evaluate: evaluate as never,
    report: report as never,
    isOperatorSsoProvider,
  });
  return { options, isOperatorSsoProvider, evaluate, report };
}

describe('the email domain policy options of the hub auth client', () => {
  it('exempts the provider that the policy names as the operator provider', async () => {
    const { options, isOperatorSsoProvider } = build();

    await expect(options.isEmailPolicyExemptSsoProvider('operator-sso')).resolves.toBe(true);
    expect(isOperatorSsoProvider).toHaveBeenCalledWith('operator-sso');
  });

  it('does not exempt any other provider', async () => {
    const { options, isOperatorSsoProvider } = build();

    await expect(options.isEmailPolicyExemptSsoProvider('customer-sso')).resolves.toBe(false);
    expect(isOperatorSsoProvider).toHaveBeenCalledWith('customer-sso');
  });

  it('routes the address check and the rejection report to the policy', () => {
    const { options, evaluate, report } = build();
    const event = { reason: 'reserved-domain' } as never;

    options.emailDomainPolicy.evaluate('ada@customer.example');
    options.onEmailRejected(event);

    expect(evaluate).toHaveBeenCalledWith('ada@customer.example');
    expect(report).toHaveBeenCalledWith(event);
  });
});
