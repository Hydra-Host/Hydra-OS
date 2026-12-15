// Proves transactional templates share the notification card shell.
// Calls the template functions for their HTML; no mail transport.
import { describe, expect, it } from 'vitest';
import { BRAND_NAME } from '../branding';
import { emailVerificationEmail } from '../templates/email-verification-email';
import { existingAccountSignUpEmail } from '../templates/existing-account-sign-up-email';
import { forgotPasswordEmail } from '../templates/forgot-password-email';
import { inAppNotificationEmail } from '../templates/in-app-notification-email';
import { invitationEmail } from '../templates/invitation-email';
import { reservationInvitationEmail } from '../templates/reservation-invitation-email';
import { signUpCodeEmail } from '../templates/sign-up-code-email';

function expectCardShell(html: string) {
  expect(html).toContain('background-color:#f6f7f9');
  expect(html).toContain('max-width:560px');
  expect(html).toContain('background-color:#ffffff');
  expect(html).toContain('border:1px solid #e5e7eb');
  expect(html).toContain('border-radius:8px');
  expect(html).toContain('BlinkMacSystemFont');
  expect(html).toContain('font-size:19px');
  expect(html).toContain('font-weight:600');
  expect(html).toContain('font-size:15px');
  expect(html).toContain('line-height:24px');
  expect(html).not.toContain('🎉');
  expect(html).not.toContain('🔐');
  expect(html).not.toContain('30px');
  expect(html).not.toContain('Manage notification preferences');
  expect(html).toContain(`The ${BRAND_NAME} Team`);
}

function expectButton(html: string) {
  expect(html).toContain('background-color:#5A4CFF');
  expect(html).toContain('padding:10px 18px');
  expect(html).toContain('border-radius:6px');
  expect(html).toContain('font-size:14px');
}

describe('shared email card', () => {
  it('renders password reset as a card with a copyable link', () => {
    const html = forgotPasswordEmail({ url: 'https://example.com/reset-password', firstName: 'Alex' });
    expectCardShell(html);
    expectButton(html);
    expect(html).toContain('Reset your password');
    expect(html).toContain('Hello');
    expect(html).toContain('Alex');
    expect(html).toContain('Or copy this link:');
    expect(html).toContain('href="https://example.com/reset-password"');
  });

  it('renders the organization invite as a card', () => {
    const html = invitationEmail({
      baseUrl: 'https://app.example.com',
      invitationId: 'inv_1',
      email: 'a+b@example.com',
      inviterName: 'Ada',
      organizationName: 'Acme',
    });
    expectCardShell(html);
    expectButton(html);
    expect(html).toContain('Join your team');
    expect(html).not.toContain('Join your team on');
    expect(html).toContain('href="https://app.example.com/accept-invitation/inv_1?email=a%2Bb%40example.com"');
    expect(html).toContain('Ada');
    expect(html).toContain('Acme');
    expect(html).toContain('48 hours');
  });

  it('renders the reservation invite as a card', () => {
    const html = reservationInvitationEmail({ baseUrl: 'https://app.example.com', reservationEndDate: '1/1/25' });
    expectCardShell(html);
    expectButton(html);
    expect(html).toContain('Accept your reservation');
    expect(html).not.toContain('Accept your reservation on');
    expect(html).toContain('href="https://app.example.com/deployments"');
    expect(html).toContain('valid until');
    expect(html).toContain('1/1/25');
  });

  it('renders the verification code inside the shared card', () => {
    const html = emailVerificationEmail({
      code: '123456',
      firstName: 'Alex',
      expirationDate: 'June 15, 2023 at 3:45 PM UTC',
    });
    expectCardShell(html);
    expect(html).toContain('Verify your email');
    expect(html).toContain('123456');
    expect(html).toContain('June 15, 2023 at 3:45 PM UTC');
    expect(html).toContain('2FA');
  });

  it('renders the sign-up code inside the shared card', () => {
    const html = signUpCodeEmail({ code: '654321', expirationDate: 'Wed, 23 Sep 2026 12:05:00 GMT' });
    expectCardShell(html);
    expect(html).toContain('Your sign-up code');
    expect(html).toContain('654321');
    expect(html).toContain('finish creating your');
    expect(html).not.toContain('2FA');
  });

  it('renders the existing-account notice with sign-in and reset links', () => {
    const html = existingAccountSignUpEmail({ baseUrl: 'https://app.example.com', firstName: 'Ada' });
    expectCardShell(html);
    expectButton(html);
    expect(html).toContain('You already have an account');
    expect(html).toContain('href="https://app.example.com/auth/login"');
    expect(html).toContain('href="https://app.example.com/auth/forgot-password"');
  });

  it('keeps severity, details, and preferences on the notification email', () => {
    const { html } = inAppNotificationEmail({
      title: 'Provisioning failed',
      body: 'Provisioning of host-1 failed.',
      alertSeverity: 'warning',
      organizationName: 'Acme Corp',
      details: [{ label: 'Server', value: 'host-1' }],
      linkUrl: 'https://app.example.com/deployments/dep-1',
      preferencesUrl: 'https://app.example.com/account/notifications',
    });
    expect(html).toContain('background-color:#f6f7f9');
    expect(html).toContain('max-width:560px');
    expect(html).toContain('#d97706');
    expect(html).toContain('#f9fafb');
    expect(html).toContain('Server: ');
    expect(html).toContain('Manage notification preferences');
    expect(html).toContain('Or copy this link:');
    expect(html).not.toContain(`The ${BRAND_NAME} Team`);
    expect(html).not.toContain('🎉');
    expect(html).not.toContain('30px');
  });
});
