import {
  IpamRoleSchema,
  VLAN_VID_MAX,
  VLAN_VID_MIN,
  VLAN_VID_RANGE_MESSAGE,
  VlanStatusSchema,
  isUnchangedPlainText,
  vlanDescriptionInputSchema,
  vlanNameInputSchema,
  type CreateVlanRequest,
  type UpdateVlanRequest,
  type Vlan,
} from '@repo/api-client';
import { enumOptions } from '@repo/domain-ui/enum-options';
import { FormCheckbox } from '@repo/ui/form/form-checkbox';
import { FormInput } from '@repo/ui/form/form-input';
import { FormSelect } from '@repo/ui/form/form-select';
import { FormTextarea } from '@repo/ui/form/form-textarea';
import type { Control } from 'react-hook-form';
import { z } from 'zod';
import { VlanGroupCombobox, VrfCombobox, ZoneCombobox } from '~/components/fk-comboboxes';

export type StoredVlanText = Pick<Vlan, 'name' | 'description'>;

export function vlanFormSchemaFor(stored: StoredVlanText | null = null) {
  return z.object({
    name: vlanNameInputSchema(stored?.name ?? null),
    vid: z.coerce.number().int().min(VLAN_VID_MIN, VLAN_VID_RANGE_MESSAGE).max(VLAN_VID_MAX, VLAN_VID_RANGE_MESSAGE),
    status: VlanStatusSchema,
    role: IpamRoleSchema.or(z.literal('')),
    description: vlanDescriptionInputSchema(stored?.description ?? null),
    vrfId: z.string(),
    zoneId: z.string(),
    vlanGroupId: z.string(),
    tagServers: z.boolean(),
    tagBridges: z.boolean(),
  });
}

export const vlanFormSchema = vlanFormSchemaFor();

export type VlanFormData = z.infer<typeof vlanFormSchema>;

export const emptyVlanForm: VlanFormData = {
  name: '',
  vid: VLAN_VID_MIN,
  status: 'ACTIVE',
  role: '',
  description: '',
  vrfId: '',
  zoneId: '',
  vlanGroupId: '',
  tagServers: true,
  tagBridges: true,
};

export function vlanFormValues(vlan: Vlan): VlanFormData {
  return {
    name: vlan.name,
    vid: vlan.vid,
    status: vlan.status,
    role: vlan.role ?? '',
    description: vlan.description ?? '',
    vrfId: vlan.vrfId ?? '',
    zoneId: vlan.zoneId ?? '',
    vlanGroupId: vlan.vlanGroupId ?? '',
    tagServers: vlan.tagServers,
    tagBridges: vlan.tagBridges,
  };
}

/** Request body shared by create and update; empty pickers clear the reference. */
export function vlanRequestBody(data: VlanFormData) {
  return {
    name: data.name,
    vid: data.vid,
    status: data.status,
    role: data.role || null,
    vrfId: data.vrfId || null,
    zoneId: data.zoneId || null,
    vlanGroupId: data.vlanGroupId || null,
    tagServers: data.tagServers,
    tagBridges: data.tagBridges,
  } satisfies CreateVlanRequest;
}

/** Update body; name and description are only sent when they differ from the stored ones, so a legacy value is never resent. */
export function vlanEditRequestBody(data: VlanFormData, stored: StoredVlanText): UpdateVlanRequest {
  const { name, ...rest } = vlanRequestBody(data);
  const body: UpdateVlanRequest = rest;
  if (!isUnchangedPlainText(stored.name)(name)) body.name = name;
  if (!isUnchangedPlainText(stored.description)(data.description)) body.description = data.description || null;
  return body;
}

const STATUS_OPTIONS = enumOptions(VlanStatusSchema);
const ROLE_OPTIONS = enumOptions(IpamRoleSchema);

export function VlanFormFields({ control, vlan }: { control: Control<VlanFormData>; vlan?: Vlan }) {
  const seed = (summary: { id: string; name: string } | null | undefined) =>
    summary ? { value: summary.id, label: summary.name } : undefined;

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <FormInput control={control} name="name" label="Name" />
      <FormInput
        control={control}
        name="vid"
        label="VID"
        type="number"
        description={`VLAN ID (${VLAN_VID_MIN}-${VLAN_VID_MAX})`}
        min={VLAN_VID_MIN}
        max={VLAN_VID_MAX}
      />
      <FormSelect control={control} name="status" label="Status" options={STATUS_OPTIONS} />
      <FormSelect control={control} name="role" label="Role" options={ROLE_OPTIONS} placeholder="None" />
      <ZoneCombobox control={control} name="zoneId" noneLabel="None" seedOption={seed(vlan?.zone)} />
      <VlanGroupCombobox control={control} name="vlanGroupId" noneLabel="None" seedOption={seed(vlan?.vlanGroup)} />
      <VrfCombobox control={control} name="vrfId" noneLabel="None (global table)" seedOption={seed(vlan?.vrf)} />
      <FormCheckbox
        control={control}
        name="tagServers"
        label="Tag on servers"
        description="Servers render this VLAN as a tagged sub-interface. Clear it when their switch ports untag it."
      />
      <FormCheckbox
        control={control}
        name="tagBridges"
        label="Tag on zone controllers"
        description="Zone controllers render this VLAN as a tagged sub-interface. Clear it when their switch ports untag it."
      />
      <div className="sm:col-span-2">
        <FormTextarea control={control} name="description" label="Description" />
      </div>
    </div>
  );
}
