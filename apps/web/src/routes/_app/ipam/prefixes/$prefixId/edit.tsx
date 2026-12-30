import { zodResolver } from '@hookform/resolvers/zod';
import { prefixDescriptionInputSchema } from '@repo/api-client';
import { PrefixVrrpVipCard } from '@repo/domain-ui/components/prefix-vrrp-vip-card';
import { PrefixDhcpConfigCard } from '@repo/domain-ui/dhcp/prefix-dhcp-config-card';
import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { Skeleton } from '@repo/ui/components/skeleton';
import { FormSelect } from '@repo/ui/form/form-select';
import { FormTextarea } from '@repo/ui/form/form-textarea';
import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import {
  PrefixCombobox,
  PrefixRoleCombobox,
  VlanCombobox,
  VrfCombobox,
  ZoneCombobox,
} from '~/components/fk-comboboxes';
import { PrefixDnsConfigCard } from '~/components/prefix-dns-config-card';
import { tsr } from '~/lib/api';
import { HubDhcpProvider } from '~/lib/dhcp-api';
import { VRRP_QUERY_KEY } from '~/routes/_app/dcim/zones/$zoneId/network';
import {
  PREFIX_FORM_DEFAULTS,
  PREFIX_ROLE_OPTIONS,
  PREFIX_STATUS_OPTIONS,
  prefixFormSchema,
  toPrefixEditPayload,
} from '../-prefix-form';

const editPrefixSchemaFor = (storedDescription: string | null) =>
  prefixFormSchema.extend({
    vlanId: z.string(),
    description: prefixDescriptionInputSchema(storedDescription),
  });

type EditPrefixFormData = z.infer<ReturnType<typeof editPrefixSchemaFor>>;

export const Route = createFileRoute('/_app/ipam/prefixes/$prefixId/edit')({
  staticData: { breadcrumb: 'Edit' },
  component: EditPrefixPage,
});

function EditPrefixPage() {
  const { prefixId } = Route.useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const { data, isPending: isLoading } = tsr.getPrefix.useQuery({
    queryKey: ['prefix', prefixId],
    queryData: { params: { id: prefixId } },
  });

  const updateMutation = tsr.updatePrefix.useMutation({
    meta: { successMessage: 'Prefix updated' },
  });

  const prefix = data?.status === 200 ? data.body : null;

  const zoneSeed = prefix?.zone ? { value: prefix.zone.id, label: prefix.zone.name } : undefined;

  const { control, handleSubmit, reset } = useForm<EditPrefixFormData>({
    resolver: zodResolver(editPrefixSchemaFor(prefix?.description ?? null)),
    defaultValues: { ...PREFIX_FORM_DEFAULTS, vlanId: '' },
  });

  useEffect(() => {
    if (prefix) {
      reset({
        status: prefix.status,
        role: prefix.role ?? '',
        zoneId: prefix.zoneId ?? '',
        vrfId: prefix.vrfId ?? '',
        parentId: prefix.parentId ?? '',
        prefixRoleId: prefix.prefixRoleId ?? '',
        vlanId: prefix.vlanId ?? '',
        description: prefix.description ?? '',
      });
    }
  }, [prefix, reset]);

  if (isLoading) return <Skeleton className="h-64" />;
  if (!prefix) return null;

  const onSubmit = async (formData: EditPrefixFormData) => {
    const oldZoneId = prefix.zoneId;
    const payload = toPrefixEditPayload(formData, prefix.description);
    const newZoneId = payload.zoneId;

    await updateMutation.mutateAsync({
      params: { id: prefixId },
      body: { ...payload, vlanId: formData.vlanId || null },
    });
    await queryClient.invalidateQueries({ queryKey: ['prefixes'] });
    await queryClient.invalidateQueries({ queryKey: ['prefix', prefixId] });
    if (oldZoneId) await queryClient.invalidateQueries({ queryKey: VRRP_QUERY_KEY(oldZoneId) });
    if (newZoneId && newZoneId !== oldZoneId)
      await queryClient.invalidateQueries({ queryKey: VRRP_QUERY_KEY(newZoneId) });
    navigate({ to: '/ipam/prefixes/$prefixId', params: { prefixId } });
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Edit Prefix</CardTitle>
          <CardDescription>Update details for {prefix.prefix}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
            <FormSelect
              control={control}
              name="status"
              label="Status"
              options={PREFIX_STATUS_OPTIONS}
              placeholder="Select status"
            />
            <FormSelect
              control={control}
              name="role"
              label="Role"
              options={PREFIX_ROLE_OPTIONS}
              placeholder="Select role"
              description="Set to Management (and a zone below) so this subnet is scanned during zone commissioning."
            />
            <ZoneCombobox
              control={control}
              name="zoneId"
              seedOption={zoneSeed}
              description="Assigning a zone lets this subnet advertise a VRRP floating IP to that zone's zone controllers."
            />
            <VrfCombobox
              control={control}
              name="vrfId"
              seedOption={prefix.vrf ? { value: prefix.vrf.id, label: prefix.vrf.name } : undefined}
            />
            <PrefixCombobox
              control={control}
              name="parentId"
              label="Allocated from"
              noneLabel="Not allocated"
              description="The prefix this one is carved out of; overlaps with it and its ancestors are allowed."
              // prefix.parent is the smallest containing prefix, which can differ from the stored parentId.
              seedOption={
                prefix.parent && prefix.parent.id === prefix.parentId
                  ? { value: prefix.parent.id, label: prefix.parent.prefix }
                  : undefined
              }
            />
            <PrefixRoleCombobox
              control={control}
              name="prefixRoleId"
              seedOption={
                prefix.prefixRole ? { value: prefix.prefixRole.id, label: prefix.prefixRole.name } : undefined
              }
            />
            <VlanCombobox
              control={control}
              name="vlanId"
              seedOption={prefix.vlan ? { value: prefix.vlan.id, label: prefix.vlan.name } : undefined}
            />
            <FormTextarea control={control} name="description" label="Description" />
            <div className="flex gap-2 pt-2">
              <Button type="submit" disabled={updateMutation.isPending}>
                {updateMutation.isPending ? 'Saving...' : 'Save Changes'}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => navigate({ to: '/ipam/prefixes/$prefixId', params: { prefixId } })}
              >
                Cancel
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <VrrpVipCard prefixId={prefixId} currentVrrpVipId={prefix.vrrpVipId} zoneId={prefix.zoneId} />

      <HubDhcpProvider>
        <PrefixDhcpConfigCard prefixId={prefixId} canEdit />
      </HubDhcpProvider>

      <PrefixDnsConfigCard prefixId={prefixId} />
    </div>
  );
}

function VrrpVipCard({
  prefixId,
  currentVrrpVipId,
  zoneId,
}: {
  prefixId: string;
  currentVrrpVipId: string | null;
  zoneId: string | null;
}) {
  const hasZone = zoneId !== null;
  const queryClient = useQueryClient();

  const { data: ipsData } = tsr.listIpsInPrefix.useQuery({
    queryKey: ['prefix', prefixId, 'ips'],
    queryData: { params: { id: prefixId } },
    enabled: hasZone,
  });
  const { data: zctrlsData } = tsr.getZctrls.useQuery({
    queryKey: ['zctrls', zoneId],
    queryData: { query: { pageSize: 100, zoneId: zoneId ?? undefined } },
    enabled: hasZone,
  });
  const { data: bindingsData } = tsr.getPrefixVrrpBindings.useQuery({
    queryKey: ['prefix', prefixId, 'vrrp-bindings'],
    queryData: { params: { id: prefixId } },
    enabled: hasZone,
  });
  const setMutation = tsr.setPrefixVrrpVip.useMutation({ meta: { successMessage: 'VRRP VIP set' } });
  const clearMutation = tsr.clearPrefixVrrpVip.useMutation({ meta: { successMessage: 'VRRP VIP cleared' } });

  const ipOptions = ipsData?.status === 200 ? ipsData.body.map((ip) => ({ label: ip.address, value: ip.id })) : [];
  const zctrls = (zctrlsData?.status === 200 ? zctrlsData.body.data : []).map((zctrl) => ({
    id: zctrl.id,
    name: zctrl.name,
    interfaces: zctrl.interfaces.map((iface) => ({ name: iface.name, ip: iface.ip_addresses?.[0]?.address ?? null })),
  }));

  const invalidate = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['prefix', prefixId] }),
      zoneId ? queryClient.invalidateQueries({ queryKey: VRRP_QUERY_KEY(zoneId) }) : Promise.resolve(),
    ]);

  return (
    <PrefixVrrpVipCard
      hasZone={hasZone}
      currentVrrpVipId={currentVrrpVipId}
      ipOptions={ipOptions}
      zctrls={zctrls}
      bindings={bindingsData?.status === 200 ? bindingsData.body : undefined}
      pending={setMutation.isPending || clearMutation.isPending}
      onSave={async (body) => {
        await setMutation.mutateAsync({ params: { id: prefixId }, body });
        await invalidate();
      }}
      onClear={async () => {
        await clearMutation.mutateAsync({ params: { id: prefixId } });
        await invalidate();
      }}
    />
  );
}
