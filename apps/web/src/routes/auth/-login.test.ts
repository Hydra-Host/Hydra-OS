import { SSO_LINK_REFUSED_CODE, SSO_SIGN_UP_REFUSED_CODE } from '@repo/api-client';
import {
  isSsoLinkError,
  normalizeSsoEmail,
  SSO_GENERIC_ERROR_MESSAGE,
  SSO_LINK_GUIDANCE_MESSAGE,
  SSO_LINK_RETRY_MESSAGE,
  SSO_NO_PROVIDER_MESSAGE,
  SSO_SIGNUP_REJECTION_MESSAGE,
  SSO_VERIFY_EMAIL_MESSAGE,
  ssoCallbackErrorMessage,
  ssoSignInErrorMessage,
} from './login';

describe('ssoSignInErrorMessage', () => {
  it('maps 404 to the no-provider guidance regardless of server message', () => {
    expect(ssoSignInErrorMessage(404, 'No provider found for the issuer')).toBe(SSO_NO_PROVIDER_MESSAGE);
    expect(ssoSignInErrorMessage(404, undefined)).toBe(SSO_NO_PROVIDER_MESSAGE);
  });

  it('sanitizes the server message for non-404 errors instead of passing it through', () => {
    expect(ssoSignInErrorMessage(400, 'Invalid OIDC configuration. Authorization URL not found.')).toBe(
      SSO_GENERIC_ERROR_MESSAGE,
    );
  });

  it('sanitizes a discovery-error message instead of leaking the provider endpoint', () => {
    expect(
      ssoSignInErrorMessage(
        400,
        'The tokenEndpoint URL (http://127.0.0.1:5556/dex/token) is not publicly routable. Use a publicly resolvable domain.',
      ),
    ).toBe(SSO_GENERIC_ERROR_MESSAGE);
  });

  it('falls back to the generic message when a non-404 error has no message', () => {
    expect(ssoSignInErrorMessage(500, undefined)).toBe(SSO_GENERIC_ERROR_MESSAGE);
    expect(ssoSignInErrorMessage(500, '')).toBe(SSO_GENERIC_ERROR_MESSAGE);
  });

  it('passes through the first-party domain-not-verified gate message verbatim', () => {
    expect(ssoSignInErrorMessage(403, 'SSO domain has not been verified for this provider')).toBe(
      'SSO domain has not been verified for this provider',
    );
  });

  it('passes through the first-party sign-in-disabled gate message verbatim', () => {
    expect(ssoSignInErrorMessage(403, 'SSO sign-in is disabled for this provider')).toBe(
      'SSO sign-in is disabled for this provider',
    );
  });

  it('still sanitizes a different 403 message rather than passing it through', () => {
    expect(ssoSignInErrorMessage(403, 'Some other forbidden reason')).toBe(SSO_GENERIC_ERROR_MESSAGE);
  });
});

describe('normalizeSsoEmail', () => {
  it('trims and lowercases a valid email', () => {
    expect(normalizeSsoEmail('  User@EXAMPLE.COM  ')).toBe('user@example.com');
  });

  it('returns the email unchanged when already normalized', () => {
    expect(normalizeSsoEmail('user@corp.example.com')).toBe('user@corp.example.com');
  });

  it('returns null for an invalid email', () => {
    expect(normalizeSsoEmail('not-an-email')).toBeNull();
    expect(normalizeSsoEmail('user@')).toBeNull();
    expect(normalizeSsoEmail('')).toBeNull();
  });

  it('returns null for whitespace-only input', () => {
    expect(normalizeSsoEmail('   ')).toBeNull();
  });
});

describe('isSsoLinkError', () => {
  it('recognises both wire forms of the link failure and nothing else', () => {
    expect(isSsoLinkError('account not linked')).toBe(true);
    expect(isSsoLinkError(SSO_LINK_GUIDANCE_MESSAGE)).toBe(true);
    expect(isSsoLinkError('unable to link account')).toBe(false);
    expect(isSsoLinkError(undefined)).toBe(false);
  });
});

describe('ssoCallbackErrorMessage', () => {
  it('maps the account-not-linked wire value to the verify-your-email message', () => {
    expect(ssoCallbackErrorMessage('account not linked')).toBe(SSO_VERIFY_EMAIL_MESSAGE);
  });

  it('maps the unable-to-link-account wire value to a retry-sso message, not the password guidance', () => {
    expect(ssoCallbackErrorMessage('unable to link account')).toBe(SSO_LINK_RETRY_MESSAGE);
    expect(ssoCallbackErrorMessage('unable to link account')).not.toBe(SSO_VERIFY_EMAIL_MESSAGE);
  });

  it('maps the refusal codes of the account gate', () => {
    expect(ssoCallbackErrorMessage(SSO_LINK_REFUSED_CODE)).toBe(SSO_LINK_RETRY_MESSAGE);
    expect(ssoCallbackErrorMessage(SSO_SIGN_UP_REFUSED_CODE)).toBe(SSO_SIGNUP_REJECTION_MESSAGE);
  });

  it('maps the gate link message arriving on the wire to the verify-your-email message', () => {
    expect(ssoCallbackErrorMessage(SSO_LINK_GUIDANCE_MESSAGE)).toBe(SSO_VERIFY_EMAIL_MESSAGE);
  });

  it('passes through the signup rejection message from the account gate', () => {
    expect(ssoCallbackErrorMessage(SSO_SIGNUP_REJECTION_MESSAGE)).toBe(SSO_SIGNUP_REJECTION_MESSAGE);
  });

  it('does not echo arbitrary error text into the banner', () => {
    expect(ssoCallbackErrorMessage('call 555-0100 to unlock your account')).toBe(SSO_GENERIC_ERROR_MESSAGE);
  });

  it('renders unknown codes as the plain generic message', () => {
    expect(ssoCallbackErrorMessage('invalid_token')).toBe(SSO_GENERIC_ERROR_MESSAGE);
  });
});
