import { zodResolver } from '@hookform/resolvers/zod';
import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { Skeleton } from '@repo/ui/components/skeleton';
import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { invalidateVlan, useVlan } from '~/components/vlans/use-vlan';
import {
  VlanFormFields,
  emptyVlanForm,
  vlanEditRequestBody,
  vlanFormSchemaFor,
  vlanFormValues,
  type VlanFormData,
} from '~/components/vlans/vlan-form';
import { tsr } from '~/lib/api';

export const Route = createFileRoute('/_app/ipam/vlans/$vlanId/edit')({
  staticData: { breadcrumb: 'Edit' },
  component: EditVlanPage,
});

function EditVlanPage() {
  const { vlanId } = Route.useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { item: vlan, isPending: isLoading } = useVlan(vlanId);

  const updateMutation = tsr.updateVlan.useMutation({
    meta: { successMessage: 'VLAN updated' },
  });

  const { control, handleSubmit, reset } = useForm<VlanFormData>({
    resolver: zodResolver(vlanFormSchemaFor(vlan ?? null)),
    defaultValues: emptyVlanForm,
  });

  useEffect(() => {
    if (vlan) reset(vlanFormValues(vlan));
  }, [vlan, reset]);

  if (isLoading) return <Skeleton className="h-64" />;
  if (!vlan) return null;

  const onSubmit = async (formData: VlanFormData) => {
    await updateMutation.mutateAsync({
      params: { id: vlanId },
      body: vlanEditRequestBody(formData, vlan),
    });
    await queryClient.invalidateQueries({ queryKey: ['vlans'] });
    await invalidateVlan(queryClient, vlanId);
    navigate({ to: '/ipam/vlans/$vlanId', params: { vlanId } });
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)}>
      <Card>
        <CardHeader>
          <CardTitle>Edit VLAN</CardTitle>
          <CardDescription>Update details for {vlan.name}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <VlanFormFields control={control} vlan={vlan} />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => navigate({ to: '/ipam/vlans/$vlanId', params: { vlanId } })}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={updateMutation.isPending}>
              {updateMutation.isPending ? 'Saving...' : 'Save Changes'}
            </Button>
          </div>
        </CardContent>
      </Card>
    </form>
  );
}
