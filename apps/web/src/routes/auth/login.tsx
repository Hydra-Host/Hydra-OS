import { zodResolver } from '@hookform/resolvers/zod';
import { SSO_LINK_REFUSED_CODE, SSO_SIGN_UP_REFUSED_CODE } from '@repo/api-client';
import { signIn, useSession } from '@repo/auth/client';
import { Button } from '@repo/ui/components/button';
import { TypewriterText } from '@repo/ui/components/typewriter-text';
import { FormInput } from '@repo/ui/form/form-input';
import { FormSubmitButton } from '@repo/ui/form/form-submit-button';
import { useMutation } from '@tanstack/react-query';
import { createFileRoute, Link, Navigate, useNavigate, useSearch } from '@tanstack/react-router';
import { AlertCircle, Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';

import { tsr } from '~/lib/api';
import { isLocalSimulationEnabled } from '~/lib/env';
import { sanitizeRedirect } from '~/lib/safe-redirect';
import { sendVerificationCode } from '~/lib/send-verification-code';
import { recallSsoEmail, rememberSsoEmail } from '~/lib/sso-email';

const loginSchema = z.object({
  email: z.string().min(1, 'Email is required').email('Invalid email address'),
  password: z.string().min(1, 'Password is required'),
});

type LoginFormData = z.infer<typeof loginSchema>;

const ssoLoginSchema = loginSchema.pick({ email: true });

type SsoLoginFormData = z.infer<typeof ssoLoginSchema>;

const SIM_DEFAULTS: LoginFormData = { email: 'hydraos@hydraos.local', password: 'hydraos' };
const EMPTY_DEFAULTS: LoginFormData = { email: '', password: '' };

const searchSchema = z.object({
  redirect: z.string().optional(),
  error: z.string().optional(),
  email: z.string().optional(),
  ssoEmail: z.string().optional(),
  verified: z.boolean().optional(),
});

export const SSO_NO_PROVIDER_MESSAGE =
  'No SSO provider is configured for this email domain. Sign in with your password instead.';
export const SSO_GENERIC_ERROR_MESSAGE = 'SSO sign-in failed. Try again or sign in with your password.';

// Non-404 messages can leak provider internals, so only these two first-party gate
// messages (packages/sso/src/sso-gate.ts) pass through; everything else is sanitized.
const SSO_GATE_MESSAGES = new Set([
  'SSO domain has not been verified for this provider',
  'SSO sign-in is disabled for this provider',
]);

export function ssoSignInErrorMessage(status: number, _message: string | undefined): string {
  if (status === 404) return SSO_NO_PROVIDER_MESSAGE;
  if (_message && SSO_GATE_MESSAGES.has(_message)) return _message;
  return SSO_GENERIC_ERROR_MESSAGE;
}

export const SSO_LINK_GUIDANCE_MESSAGE =
  'This account could not be linked automatically. Sign in with your password, then link SSO from your account settings.';
export const SSO_VERIFY_EMAIL_MESSAGE =
  "We couldn't link your SSO sign-in to your existing account. If your email address isn't verified yet, verify it and try again.";
export const SSO_LINK_RETRY_MESSAGE =
  'SSO sign-in could not finish linking your account. Try signing in with SSO again, or contact your administrator if this keeps happening.';
export const SSO_SIGNUP_REJECTION_MESSAGE =
  'Your account is not eligible for SSO sign-up. Ask an administrator for an invitation.';

export function normalizeSsoEmail(value: string): string | null {
  const email = value.trim().toLowerCase();
  return ssoLoginSchema.safeParse({ email }).success ? email : null;
}

export function isSsoLinkError(error: string | undefined): boolean {
  return error === 'account not linked' || error === SSO_LINK_GUIDANCE_MESSAGE;
}

export function ssoCallbackErrorMessage(error: string): string {
  if (isSsoLinkError(error)) {
    return SSO_VERIFY_EMAIL_MESSAGE;
  }
  // better-auth collapses a benign race and a deliberate gate rejection into this one fixed
  // value, so don't assert a password exists either way — just point back at retrying SSO.
  if (error === 'unable to link account' || error === SSO_LINK_REFUSED_CODE) {
    return SSO_LINK_RETRY_MESSAGE;
  }
  if (error === SSO_SIGN_UP_REFUSED_CODE || error === SSO_SIGNUP_REJECTION_MESSAGE) {
    return SSO_SIGNUP_REJECTION_MESSAGE;
  }
  return SSO_GENERIC_ERROR_MESSAGE;
}

export const Route = createFileRoute('/auth/login')({
  component: LoginPage,
  validateSearch: searchSchema,
});

function ErrorBanner({ message }: { message: string }) {
  return (
    <div role="alert" className="border-destructive/20 bg-destructive/5 flex items-center gap-3 border p-3">
      <AlertCircle className="text-destructive h-5 w-5" />
      <p className="text-text-primary font-mono text-sm">{message}</p>
    </div>
  );
}

function VerifyEmailPrompt({ redirect }: { redirect: string | undefined }) {
  const navigate = useNavigate();
  const rememberedEmail = recallSsoEmail();
  const sendCode = useMutation({
    mutationFn: async (email: string) => {
      const failure = await sendVerificationCode(email);
      if (failure) throw new Error(failure);
      return email;
    },
    onSuccess: (email) => {
      navigate({
        to: '/auth/verify-email',
        search: { sso: true, ...(redirect ? { redirect } : {}) },
        state: (prev) => ({ ...prev, email }),
      });
    },
  });

  return (
    <div className="flex flex-col gap-3">
      {rememberedEmail ? (
        <Button
          type="button"
          variant="secondary"
          className="w-full"
          disabled={sendCode.isPending}
          onClick={() => sendCode.mutate(rememberedEmail)}
        >
          {sendCode.isPending ? 'Sending...' : `Send a verification code to ${rememberedEmail}`}
        </Button>
      ) : (
        <Link
          to="/auth/verify-email"
          search={{ sso: true, ...(redirect ? { redirect } : {}) }}
          className="text-accent font-mono text-[13px] font-medium underline hover:no-underline"
        >
          Verify your email
        </Link>
      )}
      {sendCode.isError && <ErrorBanner message={sendCode.error.message} />}
    </div>
  );
}

export function LoginPage() {
  const navigate = useNavigate();
  const { data: session } = useSession();
  const { redirect, error, email, ssoEmail, verified } = useSearch({ from: '/auth/login' });
  const safeRedirect = sanitizeRedirect(redirect);
  const redirectTo = safeRedirect ?? '/';
  const [ssoMode, setSsoMode] = useState(Boolean(ssoEmail));
  const [ssoEmailAutoFocus, setSsoEmailAutoFocus] = useState(true);
  const ssoCallbackError = error ? ssoCallbackErrorMessage(error) : undefined;

  const form = useForm<LoginFormData>({
    resolver: zodResolver(loginSchema),
    defaultValues: email ? { email, password: '' } : isLocalSimulationEnabled() ? SIM_DEFAULTS : EMPTY_DEFAULTS,
  });

  const ssoForm = useForm<SsoLoginFormData>({
    resolver: zodResolver(ssoLoginSchema),
    defaultValues: { email: ssoEmail ?? '' },
  });

  const loginMutation = useMutation({
    mutationFn: async (data: LoginFormData) => {
      const response = await signIn.email({
        email: data.email,
        password: data.password,
      });

      if (response.error) {
        // Recover an account that signed up but never verified: resend the code and route to
        // verification instead of dead-ending on a login error. The resend page can re-send if this fails.
        if (response.error.code === 'EMAIL_NOT_VERIFIED') {
          await sendVerificationCode(data.email);
          return { needsVerification: true as const, email: data.email };
        }
        throw new Error(response.error.message || 'Invalid email or password');
      }

      return { needsVerification: false as const };
    },
  });

  const ssoMutation = useMutation({
    mutationFn: async (data: SsoLoginFormData) => {
      rememberSsoEmail(data.email);
      const response = await signIn.sso({
        email: data.email,
        callbackURL: redirectTo,
        errorCallbackURL: safeRedirect ? `/auth/login?redirect=${encodeURIComponent(safeRedirect)}` : '/auth/login',
      });

      if (response.error) {
        throw new Error(ssoSignInErrorMessage(response.error.status, response.error.message));
      }

      if (!response.data?.url) {
        throw new Error(SSO_GENERIC_ERROR_MESSAGE);
      }

      window.location.href = response.data.url;
      return response.data;
    },
  });

  const enterSsoMode = (options?: { focusEmail?: boolean }) => {
    ssoMutation.reset();
    ssoForm.reset({ email: form.getValues('email') });
    setSsoEmailAutoFocus(options?.focusEmail !== false);
    setSsoMode(true);
  };

  const checkedSsoEmailsRef = useRef(new Set<string>());
  const dismissedSsoEmailsRef = useRef(new Set<string>());
  const passwordFieldRef = useRef<HTMLDivElement>(null);
  const ssoModeRef = useRef(false);
  useEffect(() => {
    ssoModeRef.current = ssoMode;
  }, [ssoMode]);

  const exitSsoMode = () => {
    const email = normalizeSsoEmail(ssoForm.getValues('email'));
    if (email) dismissedSsoEmailsRef.current.add(email);
    setSsoMode(false);
  };

  const handleEmailBlur = () => {
    const email = normalizeSsoEmail(form.getValues('email'));
    if (!email || checkedSsoEmailsRef.current.has(email) || dismissedSsoEmailsRef.current.has(email)) return;
    checkedSsoEmailsRef.current.add(email);
    tsr.checkSsoDomain
      .query({ query: { email } })
      .then((response) => {
        if (response.status !== 200 || !response.body.ssoAvailable) return;
        if (ssoModeRef.current) return;
        if (form.getValues('password') || passwordFieldRef.current?.contains(document.activeElement)) return;
        enterSsoMode({ focusEmail: false });
      })
      .catch(() => undefined);
  };

  useEffect(() => {
    const result = loginMutation.data;
    if (!result) return;
    if (result.needsVerification) {
      navigate({
        to: '/auth/verify-email',
        search: safeRedirect ? { redirect: safeRedirect } : {},
        state: (prev) => ({ ...prev, email: result.email }),
      });
      return;
    }
    if (session) {
      navigate({ to: redirectTo });
    }
  }, [loginMutation.data, session, navigate, redirectTo, safeRedirect]);

  if (!loginMutation.isSuccess && session) {
    return <Navigate to={redirectTo} />;
  }

  if (loginMutation.isSuccess) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 py-16">
        <Loader2 className="text-text-muted h-8 w-8 animate-spin" />
        <p className="text-text-muted font-mono text-sm">Signing you in...</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-4">
        <TypewriterText as="h1" className="text-accent font-mono text-2xl font-medium" text="Login" />
        <p aria-live="polite" className="text-text-muted font-mono text-base font-light">
          {ssoMode
            ? "Enter your work email to continue with your organization's identity provider."
            : 'Welcome back! Provide your user login details.'}
        </p>
      </div>

      {verified && (
        <p role="status" className="text-status-online font-mono text-sm">
          {ssoEmail
            ? 'Your email is verified. Continue with SSO to finish signing in.'
            : 'Your email is verified. Sign in to continue.'}
        </p>
      )}

      {ssoCallbackError && <ErrorBanner message={ssoCallbackError} />}
      {isSsoLinkError(error) && <VerifyEmailPrompt redirect={safeRedirect} />}

      {ssoMode ? (
        <form onSubmit={ssoForm.handleSubmit((data) => ssoMutation.mutate(data))} className="flex flex-col gap-4">
          <FormInput
            control={ssoForm.control}
            name="email"
            label="Email Address"
            type="email"
            placeholder="Enter your work email"
            autoFocus={ssoEmailAutoFocus}
          />

          {ssoMutation.isError && <ErrorBanner message={ssoMutation.error.message} />}

          <div className="flex flex-col gap-3 pt-4">
            <FormSubmitButton className="w-full" pending={ssoMutation.isPending || ssoMutation.isSuccess}>
              Continue with SSO
            </FormSubmitButton>
            <Button type="button" variant="secondary" className="w-full" onClick={exitSsoMode}>
              Sign in with password instead
            </Button>
          </div>
        </form>
      ) : (
        <form onSubmit={form.handleSubmit((data) => loginMutation.mutate(data))} className="flex flex-col gap-4">
          <div onBlur={handleEmailBlur}>
            <FormInput
              control={form.control}
              name="email"
              label="Email Address"
              type="email"
              placeholder="Enter your email here"
              autoFocus
            />
          </div>

          <div ref={passwordFieldRef}>
            <FormInput
              control={form.control}
              name="password"
              label="Password"
              type="password"
              placeholder="Enter your password"
            />
          </div>

          {loginMutation.isError && <ErrorBanner message={loginMutation.error.message} />}

          <div className="flex flex-col gap-3 pt-4">
            <FormSubmitButton className="w-full" pending={loginMutation.isPending}>
              Login
            </FormSubmitButton>
            <Button type="button" variant="secondary" className="w-full" onClick={() => enterSsoMode()}>
              Sign in with SSO
            </Button>
          </div>

          <div className="flex items-start justify-between pt-2">
            <div className="flex flex-col gap-1">
              <Link
                to="/auth/forgot-password"
                className="text-text-muted hover:text-accent font-mono text-[13px] font-light underline"
              >
                Forgot password?
              </Link>
              <Link
                to="/auth/verify-email"
                search={safeRedirect ? { redirect: safeRedirect } : {}}
                className="text-text-muted hover:text-accent font-mono text-[13px] font-light underline"
              >
                Need to verify your email?
              </Link>
            </div>
            <div className="flex items-center gap-3">
              <span className="text-text-muted font-mono text-[13px] font-light">Don&apos;t have an account?</span>
              <Link
                to="/auth/signup"
                search={safeRedirect ? { redirect: safeRedirect } : {}}
                className="text-accent font-mono text-[13px] font-medium underline hover:no-underline"
              >
                Sign up
              </Link>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}
