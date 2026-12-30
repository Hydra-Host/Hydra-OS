import { zodResolver } from '@hookform/resolvers/zod';
import { SNMP_V3_AUTH_PROTOCOLS, SNMP_V3_PRIV_PROTOCOLS, type ZoneSnmpCredentialsRequest } from '@repo/api-client';
import { Alert, AlertDescription } from '@repo/ui/components/alert';
import { Button } from '@repo/ui/components/button';
import { FormInput } from '@repo/ui/form/form-input';
import { FormSelect } from '@repo/ui/form/form-select';
import { FormSubmitButton } from '@repo/ui/form/form-submit-button';
import { hasTelegrafSecretReference } from '@repo/utils';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';

export type SnmpCredentials = ZoneSnmpCredentialsRequest['credentials'];

const NO_PRIVACY = 'NONE';
const LITERAL_MESSAGE = 'Must not contain @{';

const formSchema = z
  .object({
    kind: z.enum(['SNMP_V3', 'SNMP_V2C']),
    community: z.string(),
    user: z.string().max(32),
    authProtocol: z.enum(SNMP_V3_AUTH_PROTOCOLS),
    authPass: z.string(),
    privProtocol: z.enum([...SNMP_V3_PRIV_PROTOCOLS, NO_PRIVACY]),
    privPass: z.string(),
  })
  .superRefine((values, ctx) => {
    const require = (path: keyof typeof values, ok: boolean, message: string) => {
      if (!ok) ctx.addIssue({ code: 'custom', path: [path], message });
    };
    if (values.kind === 'SNMP_V2C') {
      require('community', values.community.length > 0, 'Community is required');
      require('community', !hasTelegrafSecretReference(values.community), LITERAL_MESSAGE);
      return;
    }
    require('user', values.user.length > 0, 'Username is required');
    require('user', !hasTelegrafSecretReference(values.user), LITERAL_MESSAGE);
    require('authPass', values.authPass.length >= 8, 'At least 8 characters');
    if (values.privProtocol !== NO_PRIVACY) require('privPass', values.privPass.length >= 8, 'At least 8 characters');
  });
type FormValues = z.infer<typeof formSchema>;

const KIND_OPTIONS = [
  { value: 'SNMP_V3', label: 'SNMP v3' },
  { value: 'SNMP_V2C', label: 'SNMP v2c' },
];
const AUTH_OPTIONS = SNMP_V3_AUTH_PROTOCOLS.map((p) => ({ value: p, label: p }));
const PRIV_OPTIONS = [
  ...SNMP_V3_PRIV_PROTOCOLS.map((p) => ({ value: p, label: p })),
  { value: NO_PRIVACY, label: 'None (authNoPriv)' },
];

function toCredentials(values: FormValues): SnmpCredentials {
  if (values.kind === 'SNMP_V2C') return { kind: 'SNMP_V2C', secret: { community: values.community } };
  return {
    kind: 'SNMP_V3',
    secret: {
      user: values.user,
      authProtocol: values.authProtocol,
      authPass: values.authPass,
      ...(values.privProtocol === NO_PRIVACY ? {} : { privProtocol: values.privProtocol, privPass: values.privPass }),
    },
  };
}

// returns an error message to show, or null on success
export function SnmpCredentialsForm({
  submitLabel,
  onSubmit,
  onCancel,
}: {
  submitLabel: string;
  onSubmit: (credentials: SnmpCredentials) => Promise<string | null>;
  onCancel?: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      kind: 'SNMP_V3',
      community: '',
      user: '',
      authProtocol: 'SHA256',
      authPass: '',
      privProtocol: 'AES128',
      privPass: '',
    },
  });
  const kind = form.watch('kind');
  const privProtocol = form.watch('privProtocol');

  async function submit(values: FormValues) {
    setError(null);
    let message: string | null;
    try {
      message = await onSubmit(toCredentials(values));
    } catch (error) {
      // a caller that lets a request error escape must not leave the operator with a form that says nothing
      console.warn('SNMP credential save failed', error);
      message = 'Failed to save the credentials.';
    }
    if (message === null) form.reset();
    setError(message);
  }

  return (
    <form onSubmit={form.handleSubmit(submit)} className="bg-muted/30 space-y-3 rounded-md border p-4">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <FormSelect control={form.control} name="kind" label="Version" options={KIND_OPTIONS} />
      {kind === 'SNMP_V2C' ? (
        <FormInput
          control={form.control}
          name="community"
          label="Community"
          type="password"
          autoComplete="new-password"
        />
      ) : (
        <>
          <FormInput control={form.control} name="user" label="Username" autoComplete="off" />
          <div className="grid gap-3 sm:grid-cols-2">
            <FormSelect control={form.control} name="authProtocol" label="Auth protocol" options={AUTH_OPTIONS} />
            <FormInput
              control={form.control}
              name="authPass"
              label="Auth passphrase"
              type="password"
              autoComplete="new-password"
            />
            <FormSelect control={form.control} name="privProtocol" label="Privacy protocol" options={PRIV_OPTIONS} />
            {privProtocol !== NO_PRIVACY && (
              <FormInput
                control={form.control}
                name="privPass"
                label="Privacy passphrase"
                type="password"
                autoComplete="new-password"
              />
            )}
          </div>
        </>
      )}
      <div className="flex gap-2">
        <FormSubmitButton pending={form.formState.isSubmitting}>{submitLabel}</FormSubmitButton>
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}
