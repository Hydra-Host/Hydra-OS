import { zodResolver } from '@hookform/resolvers/zod';
import { rejectDisallowedPersonName } from '@repo/api-client';
import {
  completeSignUp,
  getSignUpMode,
  MAX_PASSWORD_LENGTH,
  requestSignUpCode,
  SIGN_UP_CODE_EXPIRES_IN_SECONDS,
  SIGN_UP_CODE_RESEND_COOLDOWN_SECONDS,
  SIGN_UP_PASSWORD_ERROR_CODES,
  signUp,
  useSession,
} from '@repo/auth/client';
import { TypewriterText } from '@repo/ui/components/typewriter-text';
import { FormInput } from '@repo/ui/form/form-input';
import { FormPasswordInput } from '@repo/ui/form/form-password-input';
import { FormSubmitButton } from '@repo/ui/form/form-submit-button';
import { useMutation, useQuery } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate, useSearch } from '@tanstack/react-router';
import { AlertCircle, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';

import { OtpCodeStep } from '~/components/auth/otp-code-step';
import { BRAND_NAME } from '~/lib/branding';
import { sanitizeRedirect } from '~/lib/safe-redirect';

const RESEND_COOLDOWN_SECONDS = SIGN_UP_CODE_RESEND_COOLDOWN_SECONDS;
const CODE_LIFETIME_MS = SIGN_UP_CODE_EXPIRES_IN_SECONDS * 1000;

const errorCodeSchema = z.object({ code: z.string() });

class SignUpError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code: string | undefined) {
    super(message);
    this.code = code;
  }
}

const signupSchema = z.object({
  firstName: z.string().min(1, 'First Name is required').superRefine(rejectDisallowedPersonName('First name')),
  lastName: z.string().min(1, 'Last Name is required').superRefine(rejectDisallowedPersonName('Last name')),
  email: z.string().min(1, 'Email is required').email('Invalid email address'),
  password: z
    .string()
    .min(12, 'Password must be at least 12 characters')
    .max(MAX_PASSWORD_LENGTH, `Password must be at most ${MAX_PASSWORD_LENGTH} characters`),
});

type SignupFormData = z.infer<typeof signupSchema>;

const searchSchema = z.object({
  redirect: z.string().optional(),
  email: z.string().optional(),
});

export const Route = createFileRoute('/auth/signup')({
  component: SignupPage,
  validateSearch: searchSchema,
});

interface DetailsFormProps {
  onSubmit: (data: SignupFormData) => void;
  pending: boolean;
  error: string | null;
  initial?: SignupFormData;
  safeRedirect: string | undefined;
}

function SignupDetailsForm({ onSubmit, pending, error, initial, safeRedirect }: DetailsFormProps) {
  const { email: invitedEmail } = useSearch({ from: '/auth/signup' });
  const form = useForm<SignupFormData>({
    resolver: zodResolver(signupSchema),
    defaultValues: initial ?? {
      firstName: '',
      lastName: '',
      email: invitedEmail ?? '',
      password: '',
    },
  });

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-4">
        <TypewriterText as="h1" className="text-accent font-mono text-2xl font-medium" text="Create an account" />
        <p className="text-text-muted font-mono text-base font-light">
          Enter your details to get started with {BRAND_NAME}.
        </p>
      </div>

      <form onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col gap-4">
        <FormInput control={form.control} name="firstName" label="First Name" placeholder="John" autoFocus />

        <FormInput control={form.control} name="lastName" label="Last Name" placeholder="Doe" />

        <FormInput
          control={form.control}
          name="email"
          label="Email"
          type="email"
          placeholder="m@example.com"
          readOnly={!!invitedEmail}
          description={invitedEmail ? 'Your invitation can only be accepted with this email address.' : undefined}
        />

        <FormPasswordInput
          control={form.control}
          name="password"
          label="Password"
          placeholder="Create a password (min 12 characters)"
        />

        {error && (
          <div className="border-destructive/20 bg-destructive/5 flex items-center gap-3 border p-3">
            <AlertCircle className="text-destructive h-5 w-5" />
            <p className="text-text-primary font-mono text-sm">{error}</p>
          </div>
        )}

        <div className="pt-4">
          <FormSubmitButton className="w-full" pending={pending}>
            Sign Up
          </FormSubmitButton>
        </div>

        <div className="flex items-center justify-center gap-3 pt-2">
          <span className="text-text-muted font-mono text-[13px] font-light">Already have an account?</span>
          <Link
            to="/auth/login"
            search={safeRedirect ? { redirect: safeRedirect } : {}}
            className="text-accent font-mono text-[13px] font-medium underline hover:no-underline"
          >
            Log in
          </Link>
        </div>
      </form>
    </div>
  );
}

interface CodeStepProps {
  details: SignupFormData;
  onComplete: (code: string) => void;
  onResend: () => void;
  onBack: () => void;
  verifying: boolean;
  resending: boolean;
  resent: boolean;
  resendAt: Date;
  error: string | null;
}

function SignupCodeStep({ details, onBack, ...rest }: CodeStepProps) {
  return (
    <OtpCodeStep
      {...rest}
      description={
        <>
          If {details.email} can be used, we sent a 6-digit code to it. Enter it below to create your {BRAND_NAME}{' '}
          account.
        </>
      }
    >
      <div className="flex items-center justify-center pt-2">
        <button
          type="button"
          onClick={onBack}
          className="text-accent font-mono text-[13px] font-medium underline hover:no-underline"
        >
          Use a different email
        </button>
      </div>
    </OtpCodeStep>
  );
}

function SignupUnavailable({ safeRedirect }: { safeRedirect: string | undefined }) {
  return (
    <div className="flex flex-col gap-6">
      <TypewriterText as="h1" className="text-accent font-mono text-2xl font-medium" text="Sign-up is unavailable" />
      <div className="border-destructive/20 bg-destructive/5 flex items-center gap-3 border p-3">
        <AlertCircle className="text-destructive h-5 w-5" />
        <p className="text-text-primary font-mono text-sm">
          This server has no email delivery configured, so new accounts cannot be created with a password. Contact your
          administrator or sign in with SSO.
        </p>
      </div>
      <Link
        to="/auth/login"
        search={safeRedirect ? { redirect: safeRedirect } : {}}
        className="text-accent font-mono text-[13px] font-medium underline hover:no-underline"
      >
        Back to login
      </Link>
    </div>
  );
}

function VerifyFirstSignup({ safeRedirect }: { safeRedirect: string | undefined }) {
  const navigate = useNavigate();
  const { refetch: refetchSession } = useSession();
  const [details, setDetails] = useState<SignupFormData | null>(null);
  const [resendAt, setResendAt] = useState(() => new Date(Date.now() + RESEND_COOLDOWN_SECONDS * 1000));
  const [resent, setResent] = useState(false);
  const [issued, setIssued] = useState<{ email: string; at: number } | null>(null);
  const [detailsError, setDetailsError] = useState<string | null>(null);

  const requestMutation = useMutation({
    mutationFn: async (data: SignupFormData) => {
      const hasLiveCode = issued !== null && issued.email === data.email && Date.now() - issued.at < CODE_LIFETIME_MS;
      if (hasLiveCode) return { data, fresh: false };
      const response = await requestSignUpCode({ email: data.email });
      if (response.error) throw new Error(response.error.message || 'Failed to send the code');
      return { data, fresh: true };
    },
    onSuccess: ({ data, fresh }) => {
      setDetails(data);
      setDetailsError(null);
      if (!fresh) return;
      setIssued({ email: data.email, at: Date.now() });
      setResent(false);
      setResendAt(new Date(Date.now() + RESEND_COOLDOWN_SECONDS * 1000));
    },
  });

  const resendMutation = useMutation({
    mutationFn: async (email: string) => {
      const response = await requestSignUpCode({ email });
      if (response.error) throw new Error(response.error.message || 'Failed to resend the code');
    },
    onSuccess: (_result, email) => {
      setIssued({ email, at: Date.now() });
      setResent(true);
      setResendAt(new Date(Date.now() + RESEND_COOLDOWN_SECONDS * 1000));
    },
  });

  const completeMutation = useMutation({
    mutationFn: async ({ data, code }: { data: SignupFormData; code: string }) => {
      const response = await completeSignUp({
        email: data.email,
        code,
        password: data.password,
        firstName: data.firstName,
        lastName: data.lastName,
        name: `${data.firstName} ${data.lastName}`,
      });
      if (response.error) {
        const parsed = errorCodeSchema.safeParse(response.error);
        throw new SignUpError(
          response.error.message || 'Failed to create account',
          parsed.success ? parsed.data.code : undefined,
        );
      }
    },
    onSuccess: () => {
      toast.success('Account created!');
      void refetchSession();
      navigate({
        to: '/auth/setup-two-factor',
        search: safeRedirect ? { redirect: safeRedirect } : {},
      });
    },
    onError: (error) => {
      if (error instanceof SignUpError && error.code && SIGN_UP_PASSWORD_ERROR_CODES.has(error.code)) {
        setDetailsError(error.message);
        setDetails(null);
        completeMutation.reset();
        return;
      }
      setIssued(null);
    },
  });

  if (completeMutation.isSuccess) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 py-16">
        <Loader2 className="text-text-muted h-8 w-8 animate-spin" />
        <p className="text-text-muted font-mono text-sm">Finishing sign-in...</p>
      </div>
    );
  }

  if (!details) {
    return (
      <SignupDetailsForm
        onSubmit={(data) => {
          setDetailsError(null);
          requestMutation.mutate(data);
        }}
        pending={requestMutation.isPending}
        error={requestMutation.isError ? requestMutation.error.message : detailsError}
        initial={requestMutation.variables}
        safeRedirect={safeRedirect}
      />
    );
  }

  const codeError = completeMutation.isError
    ? completeMutation.error.message
    : resendMutation.isError
      ? resendMutation.error.message
      : null;

  return (
    <SignupCodeStep
      details={details}
      onComplete={(code) => completeMutation.mutate({ data: details, code })}
      onResend={() => resendMutation.mutate(details.email)}
      onBack={() => {
        completeMutation.reset();
        resendMutation.reset();
        setDetails(null);
      }}
      verifying={completeMutation.isPending}
      resending={resendMutation.isPending}
      resent={resent}
      resendAt={resendAt}
      error={codeError}
    />
  );
}

function UnverifiedSignup({ safeRedirect }: { safeRedirect: string | undefined }) {
  const navigate = useNavigate();
  const { refetch: refetchSession } = useSession();

  const signupMutation = useMutation({
    mutationFn: async (data: SignupFormData) => {
      const response = await signUp.email({
        name: `${data.firstName} ${data.lastName}`,
        firstName: data.firstName,
        lastName: data.lastName,
        email: data.email,
        password: data.password,
      });

      if (response.error) {
        throw new Error(response.error.message || 'Failed to create account');
      }

      return { email: data.email, verified: Boolean(response.data?.token) };
    },
  });

  useEffect(() => {
    const result = signupMutation.data;
    if (!result) return;
    if (result.verified) {
      toast.success('Account created!');
      void refetchSession();
      navigate({
        to: '/auth/setup-two-factor',
        search: safeRedirect ? { redirect: safeRedirect } : {},
      });
      return;
    }
    toast.success(
      'Check your email to continue. If you already have an account, we emailed you sign-in instructions instead.',
    );
    navigate({
      to: '/auth/verify-email',
      search: safeRedirect ? { redirect: safeRedirect } : {},
      state: (prev) => ({ ...prev, email: result.email }),
    });
  }, [signupMutation.data, navigate, safeRedirect, refetchSession]);

  if (signupMutation.isSuccess) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 py-16">
        <Loader2 className="text-text-muted h-8 w-8 animate-spin" />
        <p className="text-text-muted font-mono text-sm">
          {signupMutation.data?.verified ? 'Finishing sign-in...' : 'Sending your verification code...'}
        </p>
      </div>
    );
  }

  return (
    <SignupDetailsForm
      onSubmit={(data) => signupMutation.mutate(data)}
      pending={signupMutation.isPending}
      error={signupMutation.isError ? signupMutation.error.message : null}
      safeRedirect={safeRedirect}
    />
  );
}

export function SignupPage() {
  const { redirect } = useSearch({ from: '/auth/signup' });
  const safeRedirect = sanitizeRedirect(redirect);

  const modeQuery = useQuery({
    queryKey: ['sign-up-mode'],
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async () => {
      const response = await getSignUpMode();
      if (response.error || !response.data) throw new Error(response.error?.message || 'Could not load sign-up');
      return response.data.mode;
    },
  });

  if (modeQuery.isPending) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 py-16">
        <Loader2 className="text-text-muted h-8 w-8 animate-spin" />
      </div>
    );
  }

  if (modeQuery.isError && !modeQuery.data) {
    return (
      <div className="flex flex-col gap-4">
        <div className="border-destructive/20 bg-destructive/5 flex items-center gap-3 border p-3">
          <AlertCircle className="text-destructive h-5 w-5" />
          <p className="text-text-primary font-mono text-sm">{modeQuery.error.message}</p>
        </div>
        <button
          type="button"
          onClick={() => void modeQuery.refetch()}
          className="text-accent self-start font-mono text-[13px] font-medium underline hover:no-underline"
        >
          Try again
        </button>
        <Link
          to="/auth/login"
          search={safeRedirect ? { redirect: safeRedirect } : {}}
          className="text-accent font-mono text-[13px] font-medium underline hover:no-underline"
        >
          Back to login
        </Link>
      </div>
    );
  }

  if (modeQuery.data === 'unavailable') return <SignupUnavailable safeRedirect={safeRedirect} />;
  if (modeQuery.data === 'unverified') return <UnverifiedSignup safeRedirect={safeRedirect} />;
  return <VerifyFirstSignup safeRedirect={safeRedirect} />;
}
