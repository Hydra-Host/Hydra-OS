import {
  OptionalRouteDistinguisherInputSchema,
  isUnchangedPlainText,
  routeDistinguisherInputSchema,
  vrfDescriptionInputSchema,
  vrfNameInputSchema,
  type UpdateVrfRequest,
  type Vrf,
} from '@repo/api-client';
import { FormInput } from '@repo/ui/form/form-input';
import { FormTextarea } from '@repo/ui/form/form-textarea';
import type { Control } from 'react-hook-form';
import { z } from 'zod';
import { ZoneCombobox } from '~/components/fk-comboboxes';

export const vrfFormSchema = z.object({
  name: vrfNameInputSchema(),
  rd: OptionalRouteDistinguisherInputSchema,
  description: vrfDescriptionInputSchema(),
  zoneId: z.string().uuid().or(z.literal('')),
});

export type VrfFormData = z.infer<typeof vrfFormSchema>;

export type StoredVrfText = Pick<Vrf, 'name' | 'description' | 'rd'>;

export function vrfEditFormSchema(stored: StoredVrfText | null) {
  return vrfFormSchema.extend({
    name: vrfNameInputSchema(stored?.name ?? null),
    rd: routeDistinguisherInputSchema(stored?.rd ?? null),
    description: vrfDescriptionInputSchema(stored?.description ?? null),
  });
}

/** Update body; name, route distinguisher and description are only sent when they differ from the stored ones, so a legacy value is never resent. */
export function vrfEditRequestBody(data: VrfFormData, stored: StoredVrfText): UpdateVrfRequest {
  const body: UpdateVrfRequest = { zoneId: data.zoneId || null };
  if (!isUnchangedPlainText(stored.name)(data.name)) body.name = data.name;
  if (data.rd !== (stored.rd ?? '')) body.rd = data.rd || null;
  if (!isUnchangedPlainText(stored.description)(data.description)) body.description = data.description || null;
  return body;
}

export const emptyVrfForm: VrfFormData = {
  name: '',
  rd: '',
  description: '',
  zoneId: '',
};

export function vrfFormValues(vrf: Vrf): VrfFormData {
  return {
    name: vrf.name,
    rd: vrf.rd ?? '',
    description: vrf.description ?? '',
    zoneId: vrf.zoneId ?? '',
  };
}

export function VrfFormFields({ control, vrf }: { control: Control<VrfFormData>; vrf?: Vrf }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <FormInput control={control} name="name" label="Name" />
      <FormInput control={control} name="rd" label="Route distinguisher" description="For example 65000:1" />
      <ZoneCombobox
        control={control}
        name="zoneId"
        noneLabel="None"
        seedOption={vrf?.zone ? { value: vrf.zone.id, label: vrf.zone.name } : undefined}
      />
      <div className="sm:col-span-2">
        <FormTextarea control={control} name="description" label="Description" />
      </div>
    </div>
  );
}
