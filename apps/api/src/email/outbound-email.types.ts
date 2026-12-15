import type { EmailMessage } from '@hydrahost/plugin-sdk';
import type { JobsOptions } from 'bullmq';
import { z } from 'zod';

export const OUTBOUND_EMAIL_QUEUE = 'outbound-email';
export const SEND_OUTBOUND_EMAIL_JOB = 'send-outbound-email';

export const DEFAULT_OUTBOUND_EMAIL_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 2_000 },
};

// Reset links and OTP codes are live credentials, so completed jobs do not linger and failures expire within an hour.
const CREDENTIAL_OUTBOUND_EMAIL_RETENTION = {
  removeOnComplete: true,
  removeOnFail: { age: 3_600 },
} satisfies Pick<JobsOptions, 'removeOnComplete' | 'removeOnFail'>;

// OTP codes expire in minutes, so retries stay inside that window.
export const OTP_OUTBOUND_EMAIL_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 1_000 },
  ...CREDENTIAL_OUTBOUND_EMAIL_RETENTION,
};

export const PASSWORD_RESET_OUTBOUND_EMAIL_JOB_OPTIONS: JobsOptions = {
  ...DEFAULT_OUTBOUND_EMAIL_JOB_OPTIONS,
  ...CREDENTIAL_OUTBOUND_EMAIL_RETENTION,
};

const OutboundEmailMessageSchema = z
  .object({
    to: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
    subject: z.string(),
    html: z.string(),
    text: z.string().optional(),
    from: z.string().optional(),
  })
  .transform(
    ({ to, subject, html, text, from }): EmailMessage => ({
      to,
      subject,
      html,
      ...(text !== undefined ? { text } : {}),
      ...(from !== undefined ? { from } : {}),
    }),
  );

const RawOutboundEmailJobSchema = z.object({
  kind: z.literal('raw'),
  message: OutboundEmailMessageSchema,
});

const ReservationInviteOutboundEmailJobSchema = z.object({
  kind: z.literal('reservationInvite'),
  from: z.string(),
  emails: z.array(z.string().min(1)).min(1),
  reservationEndDate: z.string(),
});

const OrganizationInviteOutboundEmailJobSchema = z.object({
  kind: z.literal('organizationInvite'),
  email: z.string().min(1),
  invitationId: z.string().min(1),
  inviterName: z.string(),
  organizationName: z.string(),
});

const EmailVerificationOutboundEmailJobSchema = z.object({
  kind: z.literal('emailVerification'),
  email: z.string().min(1),
  code: z.string().min(1),
  firstName: z.string(),
  expirationDate: z.string(),
});

const SignUpCodeOutboundEmailJobSchema = z.object({
  kind: z.literal('signUpCode'),
  email: z.string().min(1),
  code: z.string().min(1),
  expirationDate: z.string(),
});

const PasswordResetOutboundEmailJobSchema = z.object({
  kind: z.literal('passwordReset'),
  email: z.string().min(1),
  firstName: z.string(),
  url: z.string().min(1),
});

const ExistingAccountSignUpOutboundEmailJobSchema = z.object({
  kind: z.literal('existingAccountSignUp'),
  email: z.string().min(1),
  firstName: z.string(),
});

export const OutboundEmailJobSchema = z.discriminatedUnion('kind', [
  RawOutboundEmailJobSchema,
  ReservationInviteOutboundEmailJobSchema,
  OrganizationInviteOutboundEmailJobSchema,
  EmailVerificationOutboundEmailJobSchema,
  SignUpCodeOutboundEmailJobSchema,
  PasswordResetOutboundEmailJobSchema,
  ExistingAccountSignUpOutboundEmailJobSchema,
]);

export type OutboundEmailJob = z.output<typeof OutboundEmailJobSchema>;
export type OutboundEmailJobInput = z.input<typeof OutboundEmailJobSchema>;
