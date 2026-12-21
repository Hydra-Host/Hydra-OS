import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, getRouteApi } from '@tanstack/react-router';
import type { ColumnDef } from '@tanstack/react-table';
import { AlertTriangle, Check, Clipboard, Database, KeyRound } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type { ZoneRedisCredential, ZoneRegistrationTokenMetadata } from '@repo/api-client';

import { ZoneRedisCredentialDialog } from '@repo/domain-ui/components/zone-redis-credential-dialog';
import { httpStatusOf, isNotFoundError } from '@repo/domain-ui/hooks/api-errors';
import { useGuardOneTimeSecret } from '@repo/domain-ui/hooks/use-guard-one-time-secret';
import { Alert, AlertDescription, AlertTitle } from '@repo/ui/components/alert';
import {
  AlertDialog,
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
import { DataTable } from '@repo/ui/components/data-table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@repo/ui/components/dialog';
import { useCopyToClipboard } from '@repo/ui/hooks/use-copy-to-clipboard';
import { unwrapErrorMessage } from '@repo/utils';
import { useIsInstanceOperator } from '~/hooks/use-is-instance-operator';
import { usePermissions } from '~/hooks/use-permissions';
import { tsr } from '~/lib/api';

import { isRedisAclManagementDisabled } from './-redis-acl-error';
import { ZoneEnrollmentCard } from './-zone-enrollment-card';

export const Route = createFileRoute('/_app/dcim/zones/$zoneId/access')({
  staticData: { breadcrumb: 'Access' },
  component: ZoneAccessPage,
});

function ZoneAccessPage() {
  const { id: zoneId, name } = getRouteApi('/_app/dcim/zones/$zoneId').useLoaderData();
  const { can } = usePermissions();
  const { isInstanceOperator } = useIsInstanceOperator();

  return (
    <div className="space-y-4">
      {isInstanceOperator && can('zone', 'register') && <ZoneEnrollmentCard zoneId={zoneId} />}
      {isInstanceOperator && can('zone', 'register') && <RegistrationTokensCard zoneId={zoneId} zoneName={name} />}
      <RedisCredentialCard zoneId={zoneId} canRotate={can('zone', 'update')} />
    </div>
  );
}

function errorStatus(error: unknown): number | null {
  return typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
    ? error.status
    : null;
}

function RedisCredentialCard({ zoneId, canRotate }: { zoneId: string; canRotate: boolean }) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [credential, setCredential] = useState<ZoneRedisCredential | null>(null);
  const [featureDisabled, setFeatureDisabled] = useState(false);

  const { mutateAsync: rotate, isPending } = tsr.rotateZoneRedisCredential.useMutation({ meta: { silent: true } });

  const reportRotateError = (error: unknown) => {
    const status = errorStatus(error);
    if (isRedisAclManagementDisabled(error)) {
      setFeatureDisabled(true);
      toast.info('Redis ACL management is not enabled on this hub, so there is no credential to rotate.');
    } else if (status === 403) {
      toast.error('You do not have permission to rotate this zone’s Redis credential.');
    } else if (status === 404) {
      toast.error('Zone not found.');
    } else {
      toast.error('Could not rotate the Redis credential. Please try again.');
    }
  };

  const handleRotate = async () => {
    try {
      const res = await rotate({ params: { zoneId }, body: {} });
      if (res.status === 201) {
        setCredential(res.body);
      } else {
        reportRotateError(res);
      }
    } catch (error) {
      reportRotateError(error);
    } finally {
      setConfirmOpen(false);
    }
  };

  return (
    <Card>
      <ZoneRedisCredentialDialog credential={credential} onClose={() => setCredential(null)} />
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent className="sm:max-w-[440px]">
          <AlertDialogHeader>
            <AlertDialogTitle>Rotate Redis credential?</AlertDialogTitle>
            <AlertDialogDescription>
              A new password is generated for this zone&apos;s Redis ACL user and shown once. Zone controllers still
              using the old password lose Redis access immediately until reconfigured.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <Button variant="destructive" disabled={isPending} onClick={() => void handleRotate()}>
              {isPending ? 'Rotating…' : 'Rotate credential'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2">
            <Database className="h-5 w-5" />
            Redis Credential
          </CardTitle>
          <CardDescription>
            Per-zone Redis ACL user for the zone&apos;s zone controller. Passwords are shown once at the first
            registration token mint or at rotation and are never retrievable. Requires Redis ACL management to be
            enabled on this hub.
          </CardDescription>
        </div>
        {canRotate && (
          <Button
            size="sm"
            variant="outline"
            className="shrink-0 whitespace-nowrap"
            disabled={featureDisabled}
            onClick={() => setConfirmOpen(true)}
          >
            Rotate credential
          </Button>
        )}
      </CardHeader>
      {featureDisabled && (
        <CardContent>
          <Alert>
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Redis ACL management is off on this hub</AlertTitle>
            <AlertDescription>
              This hub is not managing per-zone Redis credentials, so there is nothing to rotate. An operator can enable
              it by setting <code>REDIS_ACL_MANAGEMENT_ENABLED=true</code> on the hub.
            </AlertDescription>
          </Alert>
        </CardContent>
      )}
    </Card>
  );
}

const TOKEN_QUERY_KEY = (zoneId: string) => ['zone', zoneId, 'registration-tokens'];

const tokenStatusVariant: Record<ZoneRegistrationTokenMetadata['status'], 'secondary' | 'default' | 'outline'> = {
  unused: 'default',
  consumed: 'secondary',
  expired: 'outline',
};

export function RegistrationTokensCard({ zoneId, zoneName }: { zoneId: string; zoneName: string }) {
  const [mintedToken, setMintedToken] = useState<string | null>(null);
  const [mintedRedisCredential, setMintedRedisCredential] = useState<ZoneRedisCredential | null>(null);
  const [tokenToInvalidate, setTokenToInvalidate] = useState<ZoneRegistrationTokenMetadata | null>(null);
  const queryClient = useQueryClient();

  const { data, isPending, isError, error } = tsr.listZoneRegistrationTokens.useQuery({
    queryKey: TOKEN_QUERY_KEY(zoneId),
    queryData: { params: { zoneId } },
  });

  const tokens = data?.status === 200 ? data.body : [];
  const loadFailed = isError && !isNotFoundError(error);

  const { mutateAsync: mint, isPending: isMinting } = tsr.mintZoneRegistrationToken.useMutation();

  const refetchTokens = () => queryClient.invalidateQueries({ queryKey: TOKEN_QUERY_KEY(zoneId) });

  const handleMint = async () => {
    try {
      const res = await mint({ params: { zoneId }, body: {} });
      if (res.status === 201) {
        setMintedToken(res.body.token);
        setMintedRedisCredential(res.body.redisCredential ?? null);
        await refetchTokens();
        return;
      }
    } catch (error) {
      if (httpStatusOf(error) === 409) {
        toast.error(unwrapErrorMessage(error));
        return;
      }
    }
    toast.error('Could not mint a registration token. Please try again.');
  };

  const columns: ColumnDef<ZoneRegistrationTokenMetadata>[] = [
    {
      accessorKey: 'mintedByEmail',
      header: 'Minted by',
      cell: ({ row }) => row.original.mintedByEmail ?? row.original.mintedById,
    },
    {
      accessorKey: 'mintedAt',
      header: 'Minted at',
      cell: ({ row }) => (
        <span className="text-muted-foreground text-sm">{new Date(row.original.mintedAt).toLocaleString()}</span>
      ),
    },
    {
      accessorKey: 'expiresAt',
      header: 'Expires at',
      cell: ({ row }) => (
        <span className="text-muted-foreground text-sm">{new Date(row.original.expiresAt).toLocaleString()}</span>
      ),
    },
    {
      accessorKey: 'status',
      header: 'Status',
      cell: ({ row }) => (
        <Badge variant={tokenStatusVariant[row.original.status]} className="text-xs capitalize">
          {row.original.status}
        </Badge>
      ),
    },
    {
      id: 'actions',
      header: '',
      size: 120,
      cell: ({ row }) =>
        row.original.status === 'unused' ? (
          <Button
            variant="outline"
            size="sm"
            className="text-destructive h-8 whitespace-nowrap"
            onClick={() => setTokenToInvalidate(row.original)}
          >
            Invalidate
          </Button>
        ) : null,
    },
  ];

  return (
    <Card>
      <MintedTokenDialog token={mintedToken} onClose={() => setMintedToken(null)} />
      <ZoneRedisCredentialDialog
        credential={mintedToken === null ? mintedRedisCredential : null}
        onClose={() => setMintedRedisCredential(null)}
      />
      <InvalidateTokenDialog
        zoneId={zoneId}
        token={tokenToInvalidate}
        onClose={() => setTokenToInvalidate(null)}
        onInvalidated={() => void refetchTokens()}
      />

      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-6">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="h-5 w-5" />
            Registration Tokens
          </CardTitle>
          <CardDescription>
            Single-use zone controller enrollment tokens for this data center. Each token is shown once at mint time and
            expires after 24 hours if unused.
          </CardDescription>
        </div>
        <Button size="sm" disabled={isMinting} className="shrink-0 whitespace-nowrap" onClick={() => void handleMint()}>
          {isMinting ? 'Minting…' : 'Mint registration token'}
        </Button>
      </CardHeader>
      <CardContent>
        {isPending ? (
          <div className="text-muted-foreground text-sm">Loading registration tokens…</div>
        ) : loadFailed ? (
          <p className="text-destructive text-sm">Failed to load registration tokens.</p>
        ) : (
          <DataTable columns={columns} data={tokens} emptyMessage={`No registration tokens minted for ${zoneName}.`} />
        )}
      </CardContent>
    </Card>
  );
}

function MintedTokenDialog({ token, onClose }: { token: string | null; onClose: () => void }) {
  const { copy, copied, reset } = useCopyToClipboard();
  const { dismiss, onOpenChange } = useGuardOneTimeSecret(token !== null, () => {
    reset();
    onClose();
  });

  const handleCopy = () => {
    if (!token) return;
    void copy(token);
  };

  return (
    <Dialog open={token !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Registration token minted</DialogTitle>
          <DialogDescription>
            Copy this token now and install it on the zone controller as <code>BROKKR_REGISTRATION_TOKEN</code>.
          </DialogDescription>
        </DialogHeader>

        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>This is the only time you&apos;ll see this token.</AlertTitle>
          <AlertDescription>Store it securely — it cannot be retrieved again.</AlertDescription>
        </Alert>

        <pre className="bg-muted text-muted-foreground overflow-x-auto rounded-md p-4 font-mono text-xs break-all whitespace-pre-wrap select-all">
          {token}
        </pre>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={handleCopy} className="gap-2">
            {copied ? <Check className="h-4 w-4" /> : <Clipboard className="h-4 w-4" />}
            {copied ? 'Copied!' : 'Copy to clipboard'}
          </Button>
          <Button size="sm" onClick={dismiss}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function InvalidateTokenDialog({
  zoneId,
  token,
  onClose,
  onInvalidated,
}: {
  zoneId: string;
  token: ZoneRegistrationTokenMetadata | null;
  onClose: () => void;
  onInvalidated: () => void;
}) {
  const { mutateAsync, isPending } = tsr.invalidateZoneRegistrationToken.useMutation({
    meta: { successMessage: 'Registration token invalidated' },
  });

  const handleConfirm = async () => {
    if (!token) return;
    await mutateAsync({ params: { zoneId, tokenId: token.id } });
    onInvalidated();
    onClose();
  };

  return (
    <AlertDialog
      open={token !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AlertDialogContent className="sm:max-w-[440px]">
        <AlertDialogHeader>
          <AlertDialogTitle>Invalidate registration token?</AlertDialogTitle>
          <AlertDialogDescription>
            This token will be expired immediately and can no longer be used to enroll a zone controller. The audit
            record is preserved. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={isPending} onClick={() => void handleConfirm()}>
            {isPending ? 'Invalidating…' : 'Invalidate token'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
