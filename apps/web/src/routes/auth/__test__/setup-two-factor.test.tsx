// Proves the setup page reuses a pending TOTP enrollment instead of rotating the secret on every Continue,
// and that the backup codes shown are the ones minted after verification.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const navigate = vi.fn();
const getTotpUri = vi.fn();
const enable = vi.fn();
const verifyTotp = vi.fn();
const generateBackupCodes = vi.fn();
const revokeOtherSessions = vi.fn();
const refetchSession = vi.fn();

vi.mock('@repo/auth/client', () => ({
  twoFactor: {
    getTotpUri: (...args: unknown[]) => getTotpUri(...args),
    enable: (...args: unknown[]) => enable(...args),
    verifyTotp: (...args: unknown[]) => verifyTotp(...args),
    generateBackupCodes: (...args: unknown[]) => generateBackupCodes(...args),
  },
  revokeOtherSessions: () => revokeOtherSessions(),
  useSession: () => ({ refetch: refetchSession }),
}));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => options,
  useNavigate: () => navigate,
  useSearch: () => ({}),
}));

vi.mock('react-qr-code', () => ({
  default: ({ value }: { value: string }) => <div data-testid="qr-code">{value}</div>,
}));

vi.mock('@repo/ui/components/input-otp', () => ({
  InputOTP: ({
    onComplete,
    disabled,
    maxLength,
  }: {
    onComplete: (otp: string) => void;
    disabled?: boolean;
    maxLength: number;
  }) => (
    <input
      aria-label="otp"
      disabled={disabled}
      onChange={(event) => {
        if (event.target.value.length === maxLength) onComplete(event.target.value);
      }}
    />
  ),
  InputOTPGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  InputOTPSlot: () => <span />,
}));

import { SetupTwoFactorPage } from '../setup-two-factor';

const PENDING_URI = 'otpauth://totp/Acme:user@example.com?secret=PENDINGSECRET&issuer=Acme';
const FRESH_URI = 'otpauth://totp/Acme:user@example.com?secret=FRESHSECRET&issuer=Acme';

async function submitPassword() {
  fireEvent.change(screen.getByLabelText('Confirm your password'), { target: { value: 'a-good-password' } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  });
}

async function typeCode(code: string) {
  await act(async () => {
    fireEvent.change(screen.getByLabelText('otp'), { target: { value: code } });
  });
}

function shownSecret() {
  fireEvent.click(screen.getByRole('button', { name: /enter key manually/i }));
  return screen.getByText(/SECRET$/).textContent;
}

beforeEach(() => {
  navigate.mockReset();
  getTotpUri.mockReset();
  enable.mockReset();
  verifyTotp.mockReset();
  generateBackupCodes.mockReset();
  revokeOtherSessions.mockReset().mockResolvedValue(undefined);
  refetchSession.mockReset().mockResolvedValue(undefined);
});

describe('SetupTwoFactorPage enrollment', () => {
  it('shows the pending enrollment without re-enrolling', async () => {
    getTotpUri.mockResolvedValue({ data: { totpURI: PENDING_URI }, error: null });
    render(<SetupTwoFactorPage />);
    await submitPassword();

    expect(getTotpUri).toHaveBeenCalledWith({ password: 'a-good-password' });
    expect(enable).not.toHaveBeenCalled();
    expect(shownSecret()).toBe('PENDINGSECRET');
  });

  it('shows an error and no code when the enrollment is not TOTP', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    getTotpUri.mockResolvedValue({ data: null, error: { code: 'TOTP_NOT_ENABLED', message: 'TOTP not enabled' } });
    enable.mockResolvedValue({ data: { method: 'otp', totpURI: FRESH_URI }, error: null });
    render(<SetupTwoFactorPage />);
    await submitPassword();

    expect(screen.getByText('Failed to enable two-factor authentication')).toBeDefined();
    expect(screen.queryByTestId('qr-code')).toBeNull();
    expect(warn).toHaveBeenCalledWith('Unexpected two-factor method', 'otp');
    warn.mockRestore();
  });

  it('enrolls when there is no pending enrollment', async () => {
    getTotpUri.mockResolvedValue({ data: null, error: { code: 'TOTP_NOT_ENABLED', message: 'TOTP not enabled' } });
    enable.mockResolvedValue({ data: { method: 'totp', totpURI: FRESH_URI, backupCodes: ['from-enable'] }, error: null });
    render(<SetupTwoFactorPage />);
    await submitPassword();

    expect(getTotpUri).toHaveBeenCalledWith({ password: 'a-good-password' });
    expect(enable).toHaveBeenCalledWith({ password: 'a-good-password' });
    expect(shownSecret()).toBe('FRESHSECRET');
  });

  it('surfaces a non-enrollment error without re-enrolling', async () => {
    getTotpUri.mockResolvedValue({ data: null, error: { code: 'INVALID_PASSWORD', message: 'Invalid password' } });
    render(<SetupTwoFactorPage />);
    await submitPassword();

    expect(enable).not.toHaveBeenCalled();
    expect(screen.getByText('Invalid password')).toBeInTheDocument();
  });
});

describe('SetupTwoFactorPage backup codes', () => {
  it('shows the codes minted after verification, not the ones from enrollment', async () => {
    getTotpUri.mockResolvedValue({ data: null, error: { code: 'TOTP_NOT_ENABLED', message: 'TOTP not enabled' } });
    enable.mockResolvedValue({ data: { method: 'totp', totpURI: FRESH_URI, backupCodes: ['stale-code'] }, error: null });
    verifyTotp.mockResolvedValue({ data: {}, error: null });
    generateBackupCodes.mockResolvedValue({ data: { backupCodes: ['live-code-1', 'live-code-2'] }, error: null });
    render(<SetupTwoFactorPage />);
    await submitPassword();
    await typeCode('123456');

    expect(generateBackupCodes).toHaveBeenCalledWith({ password: 'a-good-password' });
    expect(screen.getByText('live-code-1')).toBeInTheDocument();
    expect(screen.getByText('live-code-2')).toBeInTheDocument();
    expect(screen.queryByText('stale-code')).not.toBeInTheDocument();
  });

  it('stays on the verification step when the codes cannot be minted', async () => {
    getTotpUri.mockResolvedValue({ data: { totpURI: PENDING_URI }, error: null });
    verifyTotp.mockResolvedValue({ data: {}, error: null });
    generateBackupCodes.mockResolvedValue({ data: null, error: { message: 'Failed to generate backup codes' } });
    render(<SetupTwoFactorPage />);
    await submitPassword();
    await typeCode('123456');

    expect(screen.getByText('Failed to generate backup codes')).toBeInTheDocument();
    expect(screen.getByLabelText('otp')).toBeEnabled();
  });
});
