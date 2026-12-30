import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Clipboard,
  Pencil,
  Plus,
  Save,
  ShieldCheck,
  Trash2,
  Users,
  Wifi,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';

import {
  API_PREFIX,
  LOWERCASE_HOSTNAME_REGEX,
  SSO_CALLBACK_PATH,
  UpsertSsoRoleMappingRequestSchema,
  type SsoRoleMapping,
  type TestSsoConnectionResponse,
  type UpsertOrganizationSsoProviderRequest,
  type UpsertSsoRoleMappingRequest,
} from '@repo/api-client';
import { isNotFoundError } from '@repo/domain-ui/hooks/api-errors';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@repo/ui/components/alert-dialog';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { Skeleton } from '@repo/ui/components/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@repo/ui/components/table';
import { FormCheckbox } from '@repo/ui/form/form-checkbox';
import { FormInput } from '@repo/ui/form/form-input';
import { FormPasswordInput } from '@repo/ui/form/form-password-input';
import { FormSelect } from '@repo/ui/form/form-select';
import { FormSubmitButton } from '@repo/ui/form/form-submit-button';
import { useCopyToClipboard } from '@repo/ui/hooks/use-copy-to-clipboard';
import { formatShortDateTime } from '@repo/utils';
import { SsoStrictModeFields, strictModeForm, type StrictModeSource } from '~/components/sso-strict-mode-fields';
import { ORGANIZATIONS_QUERY } from '~/hooks/organizations-query';
import { tsr } from '~/lib/api';
import { BRAND_SLUG } from '~/lib/branding';

export const ssoSettingsFormSchema = z
  .object({
    // HTTPS is enforced server-side, which can tell a genuinely new issuer from a stored one
    // left untouched; a static client-side refine here can't make that distinction.
    issuer: z.string().trim().url('Must be a valid URL'),
    domain: z
      .string()
      .trim()
      .toLowerCase()
      .max(253, 'Domain must be at most 253 characters')
      .regex(LOWERCASE_HOSTNAME_REGEX, 'Domain must be a lowercase hostname'),
    clientId: z.string().trim().min(1, 'Client ID is required'),
    clientSecret: z.string(),
    enabled: z.boolean(),
    required: z.boolean(),
    hasStoredSecret: z.boolean(),
    rolesClaimName: z.string().trim().max(256, 'Roles claim name must be at most 256 characters'),
    exactDomain: z.boolean(),
    // blank means the system Member role
    defaultRoleId: z.string(),
    ...strictModeForm.shape,
  })
  .superRefine((data, ctx) => {
    strictModeForm.refine(data, ctx);
    if (!data.hasStoredSecret && data.clientSecret.trim() === '') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['clientSecret'], message: 'Client secret is required' });
    }
    if (data.required && !data.enabled) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['required'],
        message: 'Enable SSO sign-in to require SSO',
      });
    }
  });

export type SsoSettingsFormValues = z.infer<typeof ssoSettingsFormSchema>;

const EMPTY_FORM_VALUES: SsoSettingsFormValues = {
  issuer: '',
  domain: '',
  clientId: '',
  clientSecret: '',
  enabled: false,
  required: false,
  hasStoredSecret: false,
  rolesClaimName: '',
  exactDomain: false,
  defaultRoleId: '',
  ...strictModeForm.empty,
};

type ProviderFormSource = {
  issuer: string;
  domain: string;
  clientId: string;
  enabled: boolean;
  required: boolean;
  rolesClaimName: string | null;
  exactDomain: boolean;
  defaultRoleId: string | null;
} & StrictModeSource;

export function formValuesFromProvider(provider: ProviderFormSource): SsoSettingsFormValues {
  return {
    issuer: provider.issuer,
    domain: provider.domain,
    clientId: provider.clientId,
    clientSecret: '',
    enabled: provider.enabled,
    required: provider.required,
    hasStoredSecret: true,
    rolesClaimName: provider.rolesClaimName ?? '',
    exactDomain: provider.exactDomain,
    defaultRoleId: provider.defaultRoleId ?? '',
    ...strictModeForm.fromProvider(provider),
  };
}

export function toUpsertBody(values: SsoSettingsFormValues): UpsertOrganizationSsoProviderRequest {
  const clientSecret = values.clientSecret.trim();
  const rolesClaimName = values.rolesClaimName.trim();
  return {
    issuer: values.issuer,
    domain: values.domain,
    clientId: values.clientId,
    ...(clientSecret === '' ? {} : { clientSecret }),
    enabled: values.enabled,
    required: values.required,
    rolesClaimName: rolesClaimName === '' ? null : rolesClaimName,
    exactDomain: values.exactDomain,
    defaultRoleId: values.defaultRoleId === '' ? null : values.defaultRoleId,
    ...strictModeForm.toBody(values),
  };
}

type VerificationStatus = 'pending' | 'verified' | 'superseded';

const VERIFICATION_BADGES: Record<VerificationStatus, { label: string; variant: 'success' | 'warning' | 'offline' }> = {
  verified: { label: 'Verified', variant: 'success' },
  pending: { label: 'Pending verification', variant: 'warning' },
  superseded: { label: 'Claimed by another organization', variant: 'offline' },
};

type VerifyResult = { status: 'verified' | 'pending' | 'failed'; reason: string | null };

const ROLE_MAPPING_TEST_BADGES: Record<
  TestSsoConnectionResponse['roleMapping']['status'],
  { label: string; variant: 'success' | 'warning' | 'offline' }
> = {
  'not-configured': { label: 'Not configured', variant: 'offline' },
  'configured-untested': { label: 'Configured, not yet verified', variant: 'warning' },
  'configured-and-verified': { label: 'Verified', variant: 'success' },
};

const errorResponseShape = z.object({ body: z.object({ message: z.string() }) });

export function extractErrorMessage(error: unknown, fallback: string): string {
  const parsed = errorResponseShape.safeParse(error);
  return parsed.success ? parsed.data.body.message : fallback;
}

export function ssoCallbackUrl(origin: string): string {
  return `${origin}${API_PREFIX}/auth${SSO_CALLBACK_PATH}`;
}

function RecordRow({ label, value }: { label: string; value: string }) {
  const { copy, copied } = useCopyToClipboard();
  return (
    <div>
      <div className="text-muted-foreground mb-1 text-xs font-medium">{label}</div>
      <div className="flex items-center gap-2">
        <pre className="bg-muted text-muted-foreground flex-1 overflow-x-auto rounded-md p-3 font-mono text-xs break-all whitespace-pre-wrap select-all">
          {value}
        </pre>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void copy(value)}
          className="shrink-0 gap-2"
          aria-label={`Copy ${label.toLowerCase()}`}
        >
          {copied ? <Check className="h-4 w-4" /> : <Clipboard className="h-4 w-4" />}
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
    </div>
  );
}

const STRICT_PROVIDER_OWNER_HINT =
  'While strict mode is on, only an owner can change the identity provider, the email domain and its match mode, the roles claim name, Enable SSO sign-in or Require SSO, or remove the SSO provider.';

export function SsoSettingsCard({
  organizationId,
  canConfigure,
  canManageIdentityProvider,
}: {
  organizationId: string;
  canConfigure: boolean;
  canManageIdentityProvider: boolean;
}) {
  const queryClient = useQueryClient();
  const { copy, copied } = useCopyToClipboard();
  const [verifyResult, setVerifyResult] = useState<VerifyResult | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmRequiredOpen, setConfirmRequiredOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const {
    data: providerData,
    error,
    isLoading,
    isError,
    refetch,
  } = tsr.getOrganizationSsoProvider.useQuery({
    queryKey: ['organization-sso-provider', organizationId],
    queryData: {},
    enabled: canConfigure,
    retry: (failureCount, failure) => !isNotFoundError(failure) && failureCount < 1,
  });

  // A current 404 is authoritative for "no provider," since react-query v5 otherwise retains
  // stale `data` across a refetch that errors (e.g. the deleted provider's own form/callback URL).
  const providerNotFound = isError && isNotFoundError(error);
  const provider = providerNotFound ? null : providerData?.status === 200 ? providerData.body : null;
  const loadFailed = isError && !isNotFoundError(error);

  const form = useForm<SsoSettingsFormValues>({
    resolver: zodResolver(ssoSettingsFormSchema),
    defaultValues: EMPTY_FORM_VALUES,
  });

  useEffect(() => {
    form.reset(provider ? formValuesFromProvider(provider) : EMPTY_FORM_VALUES);
  }, [provider, form, canManageIdentityProvider]);

  const upsertMutation = tsr.upsertOrganizationSsoProvider.useMutation();
  const deleteMutation = tsr.deleteOrganizationSsoProvider.useMutation();
  const verifyMutation = tsr.verifyOrganizationSsoDomain.useMutation();

  const rolesQuery = tsr.listOrganizationRoles.useQuery({
    queryKey: organizationRolesQueryKey(organizationId),
    enabled: canConfigure,
  });
  const roles = rolesQuery.data?.status === 200 ? rolesQuery.data.body : [];
  const assignableRoleOptions = roles
    .filter((role) => !role.isOwnerCapable)
    .map((role) => ({ label: role.name, value: role.id }));
  const selectedDefaultRoleId = form.watch('defaultRoleId');
  // FormSelect prints the raw value of a selection that has no option
  const defaultRoleOptions =
    selectedDefaultRoleId === '' || assignableRoleOptions.some((option) => option.value === selectedDefaultRoleId)
      ? assignableRoleOptions
      : [
          ...assignableRoleOptions,
          {
            label: rolesQuery.isLoading
              ? 'Loading roles...'
              : (roles.find((role) => role.id === selectedDefaultRoleId)?.name ?? 'Role not available'),
            value: selectedDefaultRoleId,
            disabled: true,
          },
        ];

  // same request as usePermissions: the catalog role of the caller, null for a managed role
  const organizationsQuery = tsr.listOrganizations.useQuery(ORGANIZATIONS_QUERY);
  const callerRoleId =
    organizationsQuery.data?.status === 200
      ? organizationsQuery.data.body.data.find((organization) => organization.id === organizationId)?.assignedRoleId
      : undefined;
  // the hub sets the role flag with its own rule, so only a known role that is not owner-capable locks a control
  const callerIsKnownNonOwner = roles.find((role) => role.id === callerRoleId)?.isOwnerCapable === false;
  // the stored value decides: the hub refuses these changes of a strict provider by a caller who is not an owner
  const strictProviderLocked = callerIsKnownNonOwner && provider?.strict === true;

  const domainValue = form.watch('domain');
  const domainVerified =
    provider?.domainVerification.status === 'verified' && domainValue.trim().toLowerCase() === provider.domain;
  const domainEdited = provider !== null && domainValue.trim().toLowerCase() !== provider.domain;
  const hasUnsavedChanges = form.formState.isDirty;
  // the stored state decides: without the permission the api keeps sign-in on or turns it off, never on
  const canTurnSsoOn = canManageIdentityProvider || provider?.enabled === true;
  const callbackUrl = ssoCallbackUrl(window.location.origin);

  if (!canConfigure) {
    return null;
  }

  const onSubmit = async (values: SsoSettingsFormValues) => {
    setSaveSuccess(false);
    setSaveError(null);
    // the api refuses an identity change without the permission, so a locked save sends the stored values
    const submitted =
      provider && !canManageIdentityProvider
        ? {
            ...formValuesFromProvider(provider),
            enabled: values.enabled,
            required: values.required,
            strict: values.strict,
            breakGlassUserId: values.breakGlassUserId,
            demoteOnMissingClaim: values.demoteOnMissingClaim,
          }
        : values;
    try {
      const res = await upsertMutation.mutateAsync({
        body: toUpsertBody(
          domainVerified ? submitted : { ...submitted, enabled: false, required: false, strict: false },
        ),
      });
      if (res.status === 200) {
        setSaveSuccess(true);
        await queryClient.invalidateQueries({ queryKey: ['organization-sso-provider'] });
        setTimeout(() => setSaveSuccess(false), 3000);
      } else {
        setSaveError(extractErrorMessage(res, 'Failed to save SSO configuration'));
      }
    } catch (error) {
      setSaveError(extractErrorMessage(error, 'Failed to save SSO configuration'));
    }
  };

  const onVerify = async () => {
    setVerifyResult(null);
    setVerifying(true);
    try {
      const res = await verifyMutation.mutateAsync({ body: {} });
      if (res.status !== 200) {
        setVerifyResult({ status: 'failed', reason: extractErrorMessage(res, 'Failed to verify the domain') });
        return;
      }
      setVerifyResult({ status: res.body.status, reason: res.body.reason });
      if (res.body.status === 'verified') {
        toast.success('Domain verified. You can now enable SSO.');
        await queryClient.invalidateQueries({ queryKey: ['organization-sso-provider'] });
      } else if (res.body.status === 'pending') {
        toast.warning('DNS record not found yet');
      } else {
        toast.error('DNS lookup failed');
      }
    } catch (error) {
      setVerifyResult({ status: 'failed', reason: extractErrorMessage(error, 'Failed to verify the domain') });
    } finally {
      setVerifying(false);
    }
  };

  const onDelete = async () => {
    setSaveSuccess(false);
    setSaveError(null);
    setConfirmDeleteOpen(false);
    try {
      const res = await deleteMutation.mutateAsync({ body: {} });
      if (res.status === 200) {
        setVerifyResult(null);
        await queryClient.invalidateQueries({ queryKey: ['organization-sso-provider'] });
      } else {
        setSaveError(extractErrorMessage(res, 'Failed to remove the SSO provider'));
      }
    } catch (error) {
      setSaveError(extractErrorMessage(error, 'Failed to remove the SSO provider'));
    }
  };

  const renderVerificationPanel = () => {
    if (!provider) {
      return (
        <p className="text-muted-foreground text-sm">
          Save these settings to get the DNS record that proves you control the email domain.
        </p>
      );
    }
    const { status, recordName, recordValue } = provider.domainVerification;
    const badge = VERIFICATION_BADGES[status];
    return (
      <div className="space-y-3 border p-4" data-testid="sso-domain-verification">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4" />
          <span className="text-sm font-medium">Domain verification</span>
          <Badge variant={badge.variant}>{badge.label}</Badge>
        </div>
        {domainEdited ? (
          <p className="text-muted-foreground text-sm">
            Save the new domain to get its DNS record. Changing the domain resets verification and turns SSO off.
          </p>
        ) : status === 'verified' ? (
          <p className="text-muted-foreground text-sm">
            Control of {provider.domain} was proved with the TXT record at {recordName}.
          </p>
        ) : (
          <>
            <p className="text-muted-foreground text-sm">
              {status === 'superseded'
                ? 'Another organization verified this domain, so SSO here is off. Publish this record and verify to take it back. '
                : ''}
              Publish this TXT record in the DNS zone of {provider.domain}
              {canManageIdentityProvider ? ', then select Verify' : ''}. DNS changes can take a few minutes.
            </p>
            <RecordRow label="Record name" value={recordName} />
            <RecordRow label="Record value" value={recordValue} />
            {canManageIdentityProvider && (
              <div className="flex items-center gap-3">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void onVerify()}
                  disabled={verifying || hasUnsavedChanges}
                >
                  {verifying ? 'Verifying...' : 'Verify domain'}
                </Button>
                {hasUnsavedChanges && (
                  <span className="text-muted-foreground text-sm">Save your changes before you verify the domain.</span>
                )}
                {verifyResult && verifyResult.status !== 'verified' && (
                  <span role="status" className="text-sm">
                    {verifyResult.reason}
                  </span>
                )}
              </div>
            )}
          </>
        )}
      </div>
    );
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Single Sign-On (SSO)</CardTitle>
        <CardDescription>Let members sign in through your organization&apos;s OIDC identity provider.</CardDescription>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="space-y-3">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : loadFailed ? (
          <div role="alert" className="border-destructive/20 bg-destructive/5 flex items-center gap-3 border p-3">
            <AlertCircle className="text-destructive h-5 w-5" />
            <p className="text-text-primary flex-1 text-sm">Failed to load the SSO configuration.</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
              Retry
            </Button>
          </div>
        ) : !provider && !canManageIdentityProvider ? (
          <p className="text-muted-foreground text-sm">
            Single sign-on is not set up. An Owner, or a member with the identity provider permission, can set it up.
          </p>
        ) : (
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
            {!canManageIdentityProvider && (
              <p className="text-muted-foreground text-sm">
                Only an Owner, or a member with the identity provider permission, can change the issuer, email domain
                and its match mode, client ID, client secret, roles claim and default role, verify the domain, turn SSO
                sign-in on, or remove the provider.
              </p>
            )}
            {strictProviderLocked && <p className="text-muted-foreground text-sm">{STRICT_PROVIDER_OWNER_HINT}</p>}
            {/* the refetch after a verification resets the form, so edits wait until it ends */}
            <fieldset disabled={verifying} className="min-w-0 space-y-6">
              <FormInput
                control={form.control}
                name="issuer"
                label="Issuer URL"
                placeholder="https://idp.example.com"
                disabled={!canManageIdentityProvider || strictProviderLocked}
                description="OIDC issuer URL of your identity provider, used for endpoint discovery."
              />
              <div className="text-muted-foreground border-border space-y-1 border p-3 text-xs">
                <p>
                  <strong>Microsoft Entra ID:</strong> use your tenant-specific issuer (
                  <code>https://login.microsoftonline.com/&lt;tenant-id&gt;/v2.0</code>), not the generic{' '}
                  <code>common</code> or <code>organizations</code> endpoint.
                </p>
                <p>
                  Entra also omits the email address for managed users unless your tenant admin adds{' '}
                  <strong>email</strong> as an <strong>Optional Claim</strong> on the app registration — without it,
                  sign-in fails silently.
                </p>
              </div>
              <FormInput
                control={form.control}
                name="domain"
                label="Email Domain"
                placeholder="example.com"
                disabled={!canManageIdentityProvider || strictProviderLocked}
                description="Members whose email matches this domain sign in through this provider. You must prove control of it with a DNS record before SSO can be enabled."
              />
              <FormCheckbox
                control={form.control}
                name="exactDomain"
                label="Match this domain only"
                disabled={!canManageIdentityProvider || strictProviderLocked}
                description="Subdomains do not match. With this on, a provider for acme.com does not cover eu.acme.com."
              />
              <FormInput
                control={form.control}
                name="clientId"
                label="Client ID"
                placeholder={`${BRAND_SLUG}-sso`}
                disabled={!canManageIdentityProvider || strictProviderLocked}
                description="OAuth client ID from your identity provider's app registration."
              />
              <FormPasswordInput
                control={form.control}
                name="clientSecret"
                label="Client Secret"
                autoComplete="new-password"
                disabled={!canManageIdentityProvider || strictProviderLocked}
                description={
                  provider
                    ? 'Leave blank to keep the stored secret.'
                    : 'OAuth client secret from your identity provider’s app registration.'
                }
              />
              <FormInput
                control={form.control}
                name="rolesClaimName"
                label="Roles claim name"
                placeholder="roles"
                disabled={!canManageIdentityProvider || strictProviderLocked}
                description="Name of the ID-token claim carrying IdP role values; re-synced into a mapped role below on every SSO sign-in. Leave blank to disable role sync. Entra's default App Roles claim name is “roles”."
              />
              <FormSelect
                control={form.control}
                name="defaultRoleId"
                label="Default role"
                options={defaultRoleOptions}
                clearable
                placeholder={rolesQuery.isLoading ? 'Loading roles...' : 'Member'}
                description="Role of a member who joins through SSO with no invitation and no mapped role. Clear the field to use Member. You can select only a role whose permissions you hold."
                disabled={verifying || rolesQuery.isLoading || !canManageIdentityProvider}
              />
              {renderVerificationPanel()}
              <FormCheckbox
                control={form.control}
                name="enabled"
                label="Enable SSO sign-in"
                disabled={!domainVerified || !canTurnSsoOn || strictProviderLocked}
                description={
                  domainVerified && canTurnSsoOn && !canManageIdentityProvider
                    ? 'If you turn SSO sign-in off and save, you cannot turn it on again.'
                    : domainVerified || !canTurnSsoOn
                      ? 'Show this provider on the login page for matching members.'
                      : 'Available once the email domain is verified.'
                }
              />
              <FormCheckbox
                control={form.control}
                name="required"
                label="Require SSO"
                disabled={!domainVerified || strictProviderLocked}
                description="Block password sign-in for members whose email domain matches the SSO domain. Owners are exempt unless strict mode is on."
                onCheckedChange={(checked) => {
                  if (checked) {
                    form.setValue('required', false, { shouldDirty: true });
                    setConfirmRequiredOpen(true);
                  }
                }}
              />
              <SsoStrictModeFields
                control={form.control}
                setValue={form.setValue}
                organizationId={organizationId}
                domainVerified={domainVerified}
                ownerOnlyLocked={callerIsKnownNonOwner}
              />
            </fieldset>

            {saveError && (
              <div role="alert" className="border-destructive/20 bg-destructive/5 flex items-center gap-3 border p-3">
                <AlertCircle className="text-destructive h-5 w-5" />
                <p className="text-text-primary font-mono text-sm">{saveError}</p>
              </div>
            )}

            <div className="flex items-center gap-3">
              <Button type="submit" disabled={upsertMutation.isPending}>
                <Save className="mr-2 h-4 w-4" />
                {upsertMutation.isPending ? 'Saving...' : 'Save SSO Settings'}
              </Button>
              {provider && canManageIdentityProvider && (
                <Button
                  type="button"
                  variant="destructive"
                  onClick={() => setConfirmDeleteOpen(true)}
                  disabled={deleteMutation.isPending || strictProviderLocked}
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  {deleteMutation.isPending ? 'Removing...' : 'Remove SSO provider'}
                </Button>
              )}
              {saveSuccess && <span className="text-status-online text-sm font-medium">SSO settings saved!</span>}
            </div>
          </form>
        )}

        {!isLoading && !loadFailed && provider && (
          <div className="mt-6 space-y-6">
            <SsoConnectionTestSection />
            <SsoRoleMappingsSection organizationId={organizationId} />
          </div>
        )}

        <div className="mt-6">
          <div className="text-muted-foreground mb-1 text-xs font-medium">
            Callback URL (paste into your identity provider&apos;s app registration)
          </div>
          <div className="flex items-center gap-2">
            <pre className="bg-muted text-muted-foreground flex-1 overflow-x-auto rounded-md p-3 font-mono text-xs break-all whitespace-pre-wrap select-all">
              {callbackUrl}
            </pre>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void copy(callbackUrl)}
              className="shrink-0 gap-2"
            >
              {copied ? <Check className="h-4 w-4" /> : <Clipboard className="h-4 w-4" />}
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
        </div>
      </CardContent>

      <AlertDialog open={confirmRequiredOpen} onOpenChange={setConfirmRequiredOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Require SSO sign-in?</AlertDialogTitle>
            <AlertDialogDescription>
              Password sign-in and password reset will be blocked for members whose email domain matches{' '}
              {domainValue === '' ? 'the SSO domain' : domainValue}. Owners keep password sign-in as a break-glass path.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                form.setValue('required', true, { shouldDirty: true });
                setConfirmRequiredOpen(false);
              }}
            >
              Require SSO
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmDeleteOpen} onOpenChange={setConfirmDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="text-destructive h-5 w-5" />
              Remove SSO provider
            </AlertDialogTitle>
            <AlertDialogDescription>
              Members revert to password sign-in. Your identity provider configuration will be deleted and must be
              re-entered to enable SSO again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void onDelete()}>Remove SSO provider</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

function SsoConnectionTestSection() {
  const [result, setResult] = useState<TestSsoConnectionResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const testMutation = tsr.testOrganizationSsoConnection.useMutation();

  const onTest = async () => {
    setTestError(null);
    try {
      const res = await testMutation.mutateAsync({ body: {} });
      if (res.status === 200) {
        setResult(res.body);
      } else {
        setResult(null);
        setTestError(extractErrorMessage(res, 'Failed to test the SSO connection'));
      }
    } catch (error) {
      setResult(null);
      setTestError(extractErrorMessage(error, 'Failed to test the SSO connection'));
    }
  };

  const roleMappingBadge = result ? ROLE_MAPPING_TEST_BADGES[result.roleMapping.status] : null;

  return (
    <div className="border-border space-y-3 border p-4" data-testid="sso-connection-test">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Wifi className="h-4 w-4" />
          <span className="text-sm font-medium">Connection test</span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void onTest()}
          disabled={testMutation.isPending}
        >
          {testMutation.isPending ? 'Testing...' : 'Test SSO Connection'}
        </Button>
      </div>
      <p className="text-muted-foreground text-sm">
        Re-checks OIDC discovery against your issuer right now and reports whether the role-claim mapping has ever
        actually resolved a member&apos;s role. Safe to run any time, not just during setup.
      </p>

      {testError && (
        <div role="alert" className="border-destructive/20 bg-destructive/5 flex items-center gap-3 border p-3">
          <AlertCircle className="text-destructive h-5 w-5" />
          <p className="text-text-primary text-sm">{testError}</p>
        </div>
      )}

      {result && roleMappingBadge && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm">Discovery:</span>
            <Badge variant={result.discovery.ok ? 'success' : 'offline'}>
              {result.discovery.ok ? 'Reachable' : 'Unreachable'}
            </Badge>
            {!result.discovery.ok && result.discovery.error && (
              <span className="text-muted-foreground text-sm">{result.discovery.error}</span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm">Role mapping:</span>
            <Badge variant={roleMappingBadge.variant}>{roleMappingBadge.label}</Badge>
            {result.roleMapping.status === 'configured-and-verified' && result.roleMapping.lastVerifiedAt && (
              <span className="text-muted-foreground text-sm">
                {result.roleMapping.lastResolvedRoleName
                  ? `Last resolved to ${result.roleMapping.lastResolvedRoleName} on `
                  : 'Last resolved on '}
                {formatShortDateTime(result.roleMapping.lastVerifiedAt)}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

type MappingFormValues = UpsertSsoRoleMappingRequest;

const EMPTY_MAPPING_FORM: MappingFormValues = { externalValue: '', internalRoleId: '' };

function mappingsQueryKey(organizationId: string) {
  return ['sso-role-mappings', organizationId];
}

function organizationRolesQueryKey(organizationId: string) {
  return ['organization-roles', organizationId];
}

function SsoRoleMappingsSection({ organizationId }: { organizationId: string }) {
  const queryClient = useQueryClient();
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const rolesQuery = tsr.listOrganizationRoles.useQuery({
    queryKey: organizationRolesQueryKey(organizationId),
  });
  const roles = rolesQuery.data?.status === 200 ? rolesQuery.data.body : [];
  const roleOptions = roles.map((role) => ({ label: role.name, value: role.id }));

  const mappingsQuery = tsr.listSsoRoleMappings.useQuery({ queryKey: mappingsQueryKey(organizationId) });
  const mappings = mappingsQuery.data?.status === 200 ? mappingsQuery.data.body : [];
  const mappingsFailed =
    mappingsQuery.isError || (mappingsQuery.data !== undefined && mappingsQuery.data.status !== 200);

  const upsertMappingMutation = tsr.upsertSsoRoleMapping.useMutation();
  const deleteMappingMutation = tsr.deleteSsoRoleMapping.useMutation();

  const form = useForm<MappingFormValues>({
    resolver: zodResolver(UpsertSsoRoleMappingRequestSchema),
    defaultValues: EMPTY_MAPPING_FORM,
  });

  function startAdd() {
    setEditingId(null);
    setFormError(null);
    form.reset(EMPTY_MAPPING_FORM);
    setFormOpen(true);
  }

  function startEdit(mapping: SsoRoleMapping) {
    setEditingId(mapping.id);
    setFormError(null);
    form.reset({ externalValue: mapping.externalValue, internalRoleId: mapping.internalRoleId });
    setFormOpen(true);
  }

  function closeForm() {
    setFormOpen(false);
    setEditingId(null);
    setFormError(null);
    form.reset(EMPTY_MAPPING_FORM);
  }

  const onSubmitMapping = async (values: MappingFormValues) => {
    setFormError(null);
    try {
      const res = await upsertMappingMutation.mutateAsync({ body: values });
      if (res.status === 200) {
        await queryClient.invalidateQueries({ queryKey: mappingsQueryKey(organizationId) });
        closeForm();
      } else {
        setFormError(extractErrorMessage(res, 'Failed to save the role mapping'));
      }
    } catch (error) {
      setFormError(extractErrorMessage(error, 'Failed to save the role mapping'));
    }
  };

  const onDeleteMapping = async (mappingId: string) => {
    try {
      await deleteMappingMutation.mutateAsync({ params: { mappingId }, body: {} });
      await queryClient.invalidateQueries({ queryKey: mappingsQueryKey(organizationId) });
    } catch {
      // Surfaced by the global mutation error toast (see main.tsx).
    }
  };

  return (
    <div className="border-border space-y-3 border p-4" data-testid="sso-role-mappings">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4" />
          <span className="text-sm font-medium">Role sync</span>
        </div>
        {!formOpen && (
          <Button type="button" variant="outline" size="sm" onClick={startAdd}>
            <Plus className="mr-2 h-4 w-4" />
            Add mapping
          </Button>
        )}
      </div>
      <p className="text-muted-foreground text-sm">
        Map a role-claim value asserted by your identity provider to one of this organization&apos;s roles. A
        member&apos;s role is re-synced from the claim on every SSO sign-in. You can map a value only to a role whose
        permissions you hold, and only an owner can map a value to an owner-capable role.
      </p>

      {mappingsFailed ? (
        <div role="alert" className="border-destructive/20 bg-destructive/5 flex items-center gap-3 border p-3">
          <AlertCircle className="text-destructive h-5 w-5" />
          <p className="text-text-primary flex-1 text-sm">Failed to load role mappings.</p>
        </div>
      ) : mappingsQuery.isLoading ? (
        <Skeleton className="h-10 w-full" />
      ) : mappings.length > 0 ? (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>External value</TableHead>
              <TableHead>Internal role</TableHead>
              <TableHead className="w-20" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {mappings.map((mapping) => (
              <TableRow key={mapping.id}>
                <TableCell className="font-mono text-sm">{mapping.externalValue}</TableCell>
                <TableCell>{mapping.internalRoleName}</TableCell>
                <TableCell>
                  <div className="flex items-center justify-end gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={`Edit mapping for ${mapping.externalValue}`}
                      onClick={() => startEdit(mapping)}
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={`Delete mapping for ${mapping.externalValue}`}
                      disabled={deleteMappingMutation.isPending}
                      onClick={() => void onDeleteMapping(mapping.id)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        !formOpen && <p className="text-muted-foreground text-sm">No role mappings yet.</p>
      )}

      {formOpen && (
        <form
          onSubmit={(event) => void form.handleSubmit(onSubmitMapping)(event)}
          className="bg-muted/30 space-y-3 rounded-md border p-3"
        >
          <FormInput
            control={form.control}
            name="externalValue"
            label="External role-claim value"
            placeholder="Admin"
            disabled={editingId !== null}
            description={
              editingId !== null
                ? "The external value is the mapping's key — delete and re-add it to change this value."
                : "Exact value asserted by the identity provider's role claim, e.g. an Entra App Role's value string."
            }
          />
          <FormSelect
            control={form.control}
            name="internalRoleId"
            label="Internal role"
            options={roleOptions}
            placeholder={
              rolesQuery.isLoading
                ? 'Loading roles...'
                : roleOptions.length === 0
                  ? 'No eligible roles available'
                  : 'Select a role'
            }
            disabled={rolesQuery.isLoading || roleOptions.length === 0}
          />
          {formError && (
            <div role="alert" className="border-destructive/20 bg-destructive/5 flex items-center gap-3 border p-3">
              <AlertCircle className="text-destructive h-5 w-5" />
              <p className="text-text-primary text-sm">{formError}</p>
            </div>
          )}
          <div className="flex items-center gap-2">
            <FormSubmitButton control={form.control} pending={upsertMappingMutation.isPending}>
              {editingId ? 'Save mapping' : 'Add mapping'}
            </FormSubmitButton>
            <Button type="button" variant="ghost" onClick={closeForm}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
