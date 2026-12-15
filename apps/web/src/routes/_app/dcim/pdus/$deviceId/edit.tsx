import { zodResolver } from '@hookform/resolvers/zod';
import { PduPowerStatusSchema, PduVoltageTypeFormInputSchema, type Pdu } from '@repo/api-client';
import { powerStatusOptions } from '@repo/domain-ui/enum-options';
import {
  deviceCoreFormSchema,
  deviceCoreFormValues,
  deviceCoreUpdateBody,
  DeviceEditForm,
} from '@repo/domain-ui/form/device-core-form';
import { FormInput } from '@repo/ui/form/form-input';
import { FormSelect } from '@repo/ui/form/form-select';
import { createFileRoute } from '@tanstack/react-router';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { PDU_ROLE } from '~/components/devices/device-roles';
import { RoleDeviceEditPage, useRoleDeviceEdit } from '~/components/devices/role-device-edit';
import { tsr } from '~/lib/api';

const wholeNumber = z.string().regex(/^\d*$/, 'Must be a whole number, or empty to clear');

const POWER_OPTIONS = powerStatusOptions(PduPowerStatusSchema);

const SWITCHABLE_OPTIONS = [
  { label: 'Unknown', value: '' },
  { label: 'Yes', value: 'true' },
  { label: 'No', value: 'false' },
];

const editSchema = deviceCoreFormSchema.extend({
  outletCount: wholeNumber,
  ratedAmperage: wholeNumber,
  voltageType: PduVoltageTypeFormInputSchema,
  powerStatus: z.union([z.literal(''), PduPowerStatusSchema]),
  switchable: z.enum(['', 'true', 'false']),
});

type EditFormData = z.infer<typeof editSchema>;

const toNumber = (value: string) => (value.trim() === '' ? null : Number(value));

export const Route = createFileRoute('/_app/dcim/pdus/$deviceId/edit')({
  staticData: { breadcrumb: 'Edit' },
  component: EditPduPage,
});

function EditPduPage() {
  const { deviceId } = Route.useParams();
  return (
    <RoleDeviceEditPage config={PDU_ROLE} deviceId={deviceId}>
      {(device) => <PduEditForm device={device} />}
    </RoleDeviceEditPage>
  );
}

function formValues(device: Pdu): EditFormData {
  return {
    ...deviceCoreFormValues(device),
    outletCount: device.outletCount != null ? String(device.outletCount) : '',
    ratedAmperage: device.ratedAmperage != null ? String(device.ratedAmperage) : '',
    voltageType: device.voltageType ?? '',
    powerStatus: device.powerStatus ?? '',
    switchable: device.switchable === null ? '' : device.switchable ? 'true' : 'false',
  };
}

function PduEditForm({ device }: { device: Pdu }) {
  const { deviceId } = device;
  const edit = useRoleDeviceEdit(PDU_ROLE, device);
  const updateMutation = tsr.updatePdu.useMutation({ meta: { successMessage: 'PDU updated' } });
  const form = useForm<EditFormData>({ resolver: zodResolver(editSchema), defaultValues: formValues(device) });

  const onSubmit = async (formData: EditFormData) => {
    await updateMutation.mutateAsync({
      params: { deviceId },
      body: {
        ...deviceCoreUpdateBody(formData),
        outletCount: toNumber(formData.outletCount),
        ratedAmperage: toNumber(formData.ratedAmperage),
        voltageType: formData.voltageType || null,
        powerStatus: formData.powerStatus === '' ? null : formData.powerStatus,
        switchable: formData.switchable === '' ? null : formData.switchable === 'true',
      },
    });
    await edit.saved();
  };

  return (
    <DeviceEditForm form={form} {...edit.formProps} pending={updateMutation.isPending} onSubmit={onSubmit}>
      <FormInput control={form.control} name="outletCount" label="Outlets" description="Total switched outlets." />
      <FormInput
        control={form.control}
        name="ratedAmperage"
        label="Rated amperage"
        description="Total rated amperage at the inlet."
      />
      <FormInput control={form.control} name="voltageType" label="Voltage" description="e.g. 120V, 208V, 240V." />
      <FormSelect control={form.control} name="powerStatus" label="Power status" options={POWER_OPTIONS} />
      <FormSelect
        control={form.control}
        name="switchable"
        label="Switchable"
        options={SWITCHABLE_OPTIONS}
        description="Has a web UI that manages its outlets; links the primary IPv4 to it."
      />
    </DeviceEditForm>
  );
}
