import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const navigate = vi.fn();
const signUpEmail = vi.fn();
const getSignUpMode = vi.fn();
const requestSignUpCode = vi.fn();
const completeSignUp = vi.fn();
const refetchSession = vi.fn();

let search: { redirect?: string } = {};

vi.mock('@repo/auth/client', () => ({
  signUp: { email: (...args: unknown[]) => signUpEmail(...args) },
  getSignUpMode: (...args: unknown[]) => getSignUpMode(...args),
  requestSignUpCode: (...args: unknown[]) => requestSignUpCode(...args),
  completeSignUp: (...args: unknown[]) => completeSignUp(...args),
  useSession: () => ({ refetch: refetchSession }),
  MAX_PASSWORD_LENGTH: 72,
  SIGN_UP_CODE_EXPIRES_IN_SECONDS: 300,
  SIGN_UP_CODE_RESEND_COOLDOWN_SECONDS: 60,
  SIGN_UP_PASSWORD_ERROR_CODES: new Set(['PASSWORD_COMPROMISED', 'PASSWORD_TOO_LONG', 'PASSWORD_TOO_SHORT']),
}));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => options,
  useNavigate: () => navigate,
  useSearch: () => search,
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

vi.mock('@repo/ui/components/input-otp', () => ({
  InputOTP: ({
    value,
    onChange,
    onComplete,
    disabled,
    maxLength,
  }: {
    value?: string;
    onChange?: (value: string) => void;
    onComplete: (otp: string) => void;
    disabled?: boolean;
    maxLength: number;
  }) => (
    <input
      aria-label="otp"
      value={value ?? ''}
      disabled={disabled}
      onChange={(event) => {
        onChange?.(event.target.value);
        if (event.target.value.length === maxLength) onComplete(event.target.value);
      }}
    />
  ),
  InputOTPGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  InputOTPSlot: () => <span />,
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { SignupPage } from '../signup';

function renderSignup() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <SignupPage />
    </QueryClientProvider>,
  );
}

async function fillAndSubmit() {
  fireEvent.change(await screen.findByLabelText('First Name'), { target: { value: 'Ada' } });
  fireEvent.change(screen.getByLabelText('Last Name'), { target: { value: 'Lovelace' } });
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.com' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'a-long-enough-password' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign Up' }));
}

function mode(value: 'verify-first' | 'unverified' | 'unavailable') {
  getSignUpMode.mockResolvedValue({ data: { mode: value }, error: null });
}

beforeEach(() => {
  navigate.mockReset();
  signUpEmail.mockReset();
  getSignUpMode.mockReset();
  requestSignUpCode.mockReset();
  completeSignUp.mockReset();
  refetchSession.mockReset();
  vi.mocked(toast.success).mockReset();
  search = {};
});

describe('SignupPage in unavailable mode', () => {
  it('shows the clear error, hides the form and calls nothing', async () => {
    mode('unavailable');
    renderSignup();

    expect(await screen.findByText(/no email delivery configured/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(requestSignUpCode).not.toHaveBeenCalled();
    expect(signUpEmail).not.toHaveBeenCalled();
  });
});

describe('SignupPage in verify-first mode', () => {
  it('requests a code, then creates the account with the code and goes to two-factor setup', async () => {
    mode('verify-first');
    search = { redirect: '/servers' };
    requestSignUpCode.mockResolvedValue({ data: { success: true }, error: null });
    completeSignUp.mockResolvedValue({ data: { token: 'session-token' }, error: null });
    renderSignup();
    await fillAndSubmit();

    await waitFor(() => expect(requestSignUpCode).toHaveBeenCalledWith({ email: 'ada@example.com' }));
    expect(signUpEmail).not.toHaveBeenCalled();
    expect(completeSignUp).not.toHaveBeenCalled();

    fireEvent.change(await screen.findByLabelText('otp'), { target: { value: '123456' } });

    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(completeSignUp).toHaveBeenCalledWith({
      email: 'ada@example.com',
      code: '123456',
      password: 'a-long-enough-password',
      firstName: 'Ada',
      lastName: 'Lovelace',
      name: 'Ada Lovelace',
    });
    expect(refetchSession).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({ to: '/auth/setup-two-factor', search: { redirect: '/servers' } });
  });

  it('shows the enumeration-safe copy on the code step', async () => {
    mode('verify-first');
    requestSignUpCode.mockResolvedValue({ data: { success: true }, error: null });
    renderSignup();
    await fillAndSubmit();

    expect(await screen.findByText(/If ada@example.com can be used/)).toBeInTheDocument();
  });

  it('stays on the code step and clears the code when it is rejected', async () => {
    mode('verify-first');
    requestSignUpCode.mockResolvedValue({ data: { success: true }, error: null });
    completeSignUp.mockResolvedValue({ data: null, error: { message: 'The code is invalid or has expired' } });
    renderSignup();
    await fillAndSubmit();

    fireEvent.change(await screen.findByLabelText('otp'), { target: { value: '654321' } });

    expect(await screen.findByText('The code is invalid or has expired')).toBeInTheDocument();
    await waitFor(() => expect((screen.getByLabelText('otp') as HTMLInputElement).value).toBe(''));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('returns to the details form on a password rejection and reuses the pending code', async () => {
    mode('verify-first');
    requestSignUpCode.mockResolvedValue({ data: { success: true }, error: null });
    completeSignUp.mockResolvedValueOnce({
      data: null,
      error: { message: 'This password has appeared in a known data breach.', code: 'PASSWORD_COMPROMISED' },
    });
    completeSignUp.mockResolvedValueOnce({ data: { token: 'session-token' }, error: null });
    renderSignup();
    await fillAndSubmit();

    fireEvent.change(await screen.findByLabelText('otp'), { target: { value: '123456' } });

    expect(await screen.findByText('This password has appeared in a known data breach.')).toBeInTheDocument();
    expect(screen.queryByLabelText('otp')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'another-long-passphrase' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign Up' }));
    fireEvent.change(await screen.findByLabelText('otp'), { target: { value: '123456' } });

    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(requestSignUpCode).toHaveBeenCalledTimes(1);
    expect(completeSignUp).toHaveBeenLastCalledWith(expect.objectContaining({ password: 'another-long-passphrase' }));
  });

  it('requests a fresh code after a wrong code when the same email is resubmitted', async () => {
    mode('verify-first');
    requestSignUpCode.mockResolvedValue({ data: { success: true }, error: null });
    completeSignUp.mockResolvedValue({ data: null, error: { message: 'The code is invalid or has expired' } });
    renderSignup();
    await fillAndSubmit();
    fireEvent.change(await screen.findByLabelText('otp'), { target: { value: '654321' } });
    await screen.findByText('The code is invalid or has expired');

    fireEvent.click(screen.getByRole('button', { name: 'Use a different email' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sign Up' }));

    await waitFor(() => expect(requestSignUpCode).toHaveBeenCalledTimes(2));
  });

  it('requests a code for a different email and completes with it', async () => {
    mode('verify-first');
    requestSignUpCode.mockResolvedValue({ data: { success: true }, error: null });
    completeSignUp.mockResolvedValue({ data: { token: 'session-token' }, error: null });
    renderSignup();
    await fillAndSubmit();
    fireEvent.click(await screen.findByRole('button', { name: 'Use a different email' }));

    fireEvent.change(await screen.findByLabelText('Email'), { target: { value: 'grace@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign Up' }));
    await waitFor(() => expect(requestSignUpCode).toHaveBeenLastCalledWith({ email: 'grace@example.com' }));
    fireEvent.change(await screen.findByLabelText('otp'), { target: { value: '123456' } });

    await waitFor(() => expect(completeSignUp).toHaveBeenCalled());
    expect(requestSignUpCode).toHaveBeenCalledTimes(2);
    expect(completeSignUp).toHaveBeenCalledWith(expect.objectContaining({ email: 'grace@example.com' }));
  });

  it('keeps the code step when the mode query errors after it loaded', async () => {
    mode('verify-first');
    requestSignUpCode.mockResolvedValue({ data: { success: true }, error: null });
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <SignupPage />
      </QueryClientProvider>,
    );
    await fillAndSubmit();
    await screen.findByLabelText('otp');

    getSignUpMode.mockResolvedValue({ data: null, error: { message: 'Too many requests' } });
    await client.refetchQueries({ queryKey: ['sign-up-mode'] });

    expect(screen.getByLabelText('otp')).toBeInTheDocument();
  });

  it('rejects a password over 72 characters before requesting a code', async () => {
    mode('verify-first');
    renderSignup();
    fireEvent.change(await screen.findByLabelText('First Name'), { target: { value: 'Ada' } });
    fireEvent.change(screen.getByLabelText('Last Name'), { target: { value: 'Lovelace' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'x'.repeat(73) } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign Up' }));

    expect(await screen.findByText('Password must be at most 72 characters')).toBeInTheDocument();
    expect(requestSignUpCode).not.toHaveBeenCalled();
  });

  it('rejects a refused character in a name before requesting a code', async () => {
    mode('verify-first');
    renderSignup();
    fireEvent.change(await screen.findByLabelText('First Name'), { target: { value: 'Ada\u202E' } });
    fireEvent.change(screen.getByLabelText('Last Name'), { target: { value: 'Lovelace' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'a-long-enough-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign Up' }));

    expect(await screen.findByText('First name contains characters that are not allowed: U+202E')).toBeInTheDocument();
    expect(requestSignUpCode).not.toHaveBeenCalled();
  });

  it('offers a retry and a way back when the mode lookup fails', async () => {
    getSignUpMode.mockResolvedValueOnce({ data: null, error: { message: 'Too many requests' } });
    getSignUpMode.mockResolvedValueOnce({ data: { mode: 'verify-first' }, error: null });
    renderSignup();

    expect(await screen.findByText('Too many requests')).toBeInTheDocument();
    expect(screen.getByText('Back to login')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByLabelText('First Name')).toBeInTheDocument();
  });

  it('surfaces a request-code failure and stays on the details form', async () => {
    mode('verify-first');
    requestSignUpCode.mockResolvedValue({ data: null, error: { message: 'Too many requests' } });
    renderSignup();
    await fillAndSubmit();

    expect(await screen.findByText('Too many requests')).toBeInTheDocument();
    expect(screen.queryByLabelText('otp')).not.toBeInTheDocument();
  });
});

describe('SignupPage code step resend and expiry', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mode('verify-first');
    requestSignUpCode.mockResolvedValue({ data: { success: true }, error: null });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('disables resend during the cooldown, then resends and confirms', async () => {
    renderSignup();
    await fillAndSubmit();
    const resend = await screen.findByRole('button', { name: /Resend in/ });
    expect(resend).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    const ready = screen.getByRole('button', { name: 'Resend code' });
    expect(ready).toBeEnabled();
    fireEvent.click(ready);

    expect(await screen.findByText('A new code is on its way.')).toBeInTheDocument();
    expect(requestSignUpCode).toHaveBeenCalledTimes(2);
  });

  it('shows a resend failure on the code step', async () => {
    renderSignup();
    await fillAndSubmit();
    await screen.findByLabelText('otp');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    requestSignUpCode.mockResolvedValue({ data: null, error: { message: 'Too many requests' } });

    fireEvent.click(screen.getByRole('button', { name: 'Resend code' }));

    expect(await screen.findByText('Too many requests')).toBeInTheDocument();
    expect(screen.getByLabelText('otp')).toBeInTheDocument();
  });

  it('requests a new code for the same email once the previous one has expired', async () => {
    renderSignup();
    await fillAndSubmit();
    fireEvent.click(await screen.findByRole('button', { name: 'Use a different email' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(301_000);
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Sign Up' }));

    await waitFor(() => expect(requestSignUpCode).toHaveBeenCalledTimes(2));
  });
});

describe('SignupPage in unverified mode', () => {
  it('goes to two-factor setup and refetches the session when a token comes back', async () => {
    mode('unverified');
    search = { redirect: '/servers' };
    signUpEmail.mockResolvedValue({ data: { token: 'session-token' }, error: null });
    renderSignup();
    await fillAndSubmit();

    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(requestSignUpCode).not.toHaveBeenCalled();
    expect(refetchSession).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({
      to: '/auth/setup-two-factor',
      search: { redirect: '/servers' },
    });
  });

  it('goes to email verification with the address in router state when no token comes back', async () => {
    mode('unverified');
    signUpEmail.mockResolvedValue({ data: { token: null }, error: null });
    renderSignup();
    await fillAndSubmit();

    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(refetchSession).not.toHaveBeenCalled();

    const call = navigate.mock.calls[0][0];
    expect(call.to).toBe('/auth/verify-email');
    expect(call.search).toEqual({});
    expect(call.state({})).toEqual({ email: 'ada@example.com' });
    expect(toast.success).toHaveBeenCalledWith(
      'Check your email to continue. If you already have an account, we emailed you sign-in instructions instead.',
    );
  });

  it('surfaces the error and stays put when sign-up fails', async () => {
    mode('unverified');
    signUpEmail.mockResolvedValue({ data: null, error: { message: 'Email already in use' } });
    renderSignup();
    await fillAndSubmit();

    expect(await screen.findByText('Email already in use')).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
    expect(refetchSession).not.toHaveBeenCalled();
  });
});
