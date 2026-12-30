import { zodResolver } from '@hookform/resolvers/zod';
import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { Skeleton } from '@repo/ui/components/skeleton';
import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { invalidateVrf, useVrf } from '~/components/vrfs/use-vrf';
import {
  VrfFormFields,
  emptyVrfForm,
  vrfEditFormSchema,
  vrfEditRequestBody,
  vrfFormValues,
  type VrfFormData,
} from '~/components/vrfs/vrf-form';
import { tsr } from '~/lib/api';

export const Route = createFileRoute('/_app/ipam/vrfs/$vrfId/edit')({
  staticData: { breadcrumb: 'Edit' },
  component: EditVrfPage,
});

function EditVrfPage() {
  const { vrfId } = Route.useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { item: vrf, isPending: isLoading } = useVrf(vrfId);

  const updateMutation = tsr.updateVrf.useMutation({
    meta: { successMessage: 'VRF updated' },
  });

  const { control, handleSubmit, reset } = useForm<VrfFormData>({
    resolver: zodResolver(vrfEditFormSchema(vrf ?? null)),
    defaultValues: emptyVrfForm,
  });

  useEffect(() => {
    if (vrf) reset(vrfFormValues(vrf));
  }, [vrf, reset]);

  if (isLoading) return <Skeleton className="h-64" />;
  if (!vrf) return null;

  const onSubmit = async (formData: VrfFormData) => {
    await updateMutation.mutateAsync({
      params: { id: vrfId },
      body: vrfEditRequestBody(formData, vrf),
    });
    await queryClient.invalidateQueries({ queryKey: ['vrfs'] });
    await invalidateVrf(queryClient, vrfId);
    navigate({ to: '/ipam/vrfs/$vrfId', params: { vrfId } });
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)}>
      <Card>
        <CardHeader>
          <CardTitle>Edit VRF</CardTitle>
          <CardDescription>Update details for {vrf.name}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <VrfFormFields control={control} vrf={vrf} />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => navigate({ to: '/ipam/vrfs/$vrfId', params: { vrfId } })}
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
