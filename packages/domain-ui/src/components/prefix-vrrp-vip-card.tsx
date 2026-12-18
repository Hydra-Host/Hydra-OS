import { zodResolver } from '@hookform/resolvers/zod';
import type { VrrpBinding } from '@repo/api-client';
import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { FormSelect } from '@repo/ui/form/form-select';
import { FormSubmitButton } from '@repo/ui/form/form-submit-button';
import { Plus, Trash2 } from 'lucide-react';
import { useEffect } from 'react';
import { useFieldArray, useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';

const vrrpSchema = z.object({
  vrrpVipId: z.string().min(1, 'Select an IP address'),
  bindings: z.array(z.object({ bridgeId: z.string(), iface: z.string() })),
});
type VrrpFormData = z.infer<typeof vrrpSchema>;

export interface VrrpZctrl {
  id: string;
  name: string;
  interfaces: { name: string; ip: string | null }[];
}

interface PrefixVrrpVipCardProps {
  hasZone: boolean;
  currentVrrpVipId: string | null;
  ipOptions: { label: string; value: string }[];
  zctrls: VrrpZctrl[];
  /** Undefined until loaded; must keep its identity between renders, since a new value resets the form. */
  bindings: readonly VrrpBinding[] | undefined;
  pending: boolean;
  /** When set, the card cannot set a VIP or add a binding: Save and Add are hidden and removing a binding saves at once. */
  readOnlyNote?: string;
  onSave: (body: { vrrpVipId: string; bindings: VrrpBinding[] }) => Promise<void>;
  onClear: () => Promise<void>;
}

/** A prefix's VRRP floating IP and the zone controllers that bind it; the app supplies the data and the writes. */
export function PrefixVrrpVipCard({
  hasZone,
  currentVrrpVipId,
  ipOptions,
  zctrls,
  bindings,
  pending,
  readOnlyNote,
  onSave,
  onClear,
}: PrefixVrrpVipCardProps) {
  const { control, handleSubmit, reset, setValue } = useForm<VrrpFormData>({
    resolver: zodResolver(vrrpSchema),
    defaultValues: { vrrpVipId: '', bindings: [] },
  });
  const { fields, append, remove } = useFieldArray({
    control,
    name: 'bindings',
  });
  const watchedBindings = useWatch({ control, name: 'bindings' }) ?? [];
  const zctrlById = new Map(zctrls.map((zctrl) => [zctrl.id, zctrl]));

  useEffect(() => {
    reset({
      vrrpVipId: currentVrrpVipId ?? '',
      bindings: bindings?.map(({ bridgeId, iface }) => ({ bridgeId, iface })) ?? [],
    });
  }, [currentVrrpVipId, bindings, reset]);

  const zctrlOptionsFor = (index: number) => {
    const chosenElsewhere = new Set(
      watchedBindings.map((b, i) => (i === index ? '' : b?.bridgeId)).filter((id): id is string => Boolean(id)),
    );
    const own = watchedBindings[index]?.bridgeId ?? '';
    return zctrls
      .filter((zctrl) => !chosenElsewhere.has(zctrl.id) || zctrl.id === own)
      .map((zctrl) => ({ label: zctrl.name, value: zctrl.id }));
  };

  const ifaceOptionsFor = (index: number) =>
    (zctrlById.get(watchedBindings[index]?.bridgeId ?? '')?.interfaces ?? []).map((iface) => ({
      label: iface.ip ? `${iface.name} (${iface.ip})` : iface.name,
      value: iface.name,
    }));

  const onSubmit = async (formData: VrrpFormData) => {
    const hasHalfFilledRow = formData.bindings.some((binding) => (binding.bridgeId === '') !== (binding.iface === ''));
    if (hasHalfFilledRow) {
      toast.error('Each zone controller binding needs both a zone controller and an interface (or remove the row).');
      return;
    }
    await onSave({
      vrrpVipId: formData.vrrpVipId,
      bindings: formData.bindings.flatMap((binding) =>
        binding.bridgeId && binding.iface ? [{ bridgeId: binding.bridgeId, iface: binding.iface }] : [],
      ),
    });
  };

  const handleClear = async () => {
    await onClear();
    reset({ vrrpVipId: '', bindings: [] });
  };

  const readOnly = readOnlyNote !== undefined;
  const canAddZctrl = hasZone && fields.length < zctrls.length;

  const removeBinding = async (index: number) => {
    if (!readOnly || !currentVrrpVipId) {
      remove(index);
      return;
    }
    await onSave({
      vrrpVipId: currentVrrpVipId,
      bindings: (bindings ?? []).flatMap(({ bridgeId, iface }, bindingIndex) =>
        bindingIndex === index ? [] : [{ bridgeId, iface }],
      ),
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>VRRP Virtual IP</CardTitle>
        <CardDescription>
          Floating IP the active zone controller binds for this subnet — gives DHCP/DNS/TFTP/HTTP clients a stable
          address across zone controller failover. Add the zone controllers that should hold it (typically the failover
          pair) and pick each one&apos;s NIC. Requires the prefix to be assigned to a zone.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
          <FormSelect
            control={control}
            name="vrrpVipId"
            label="Virtual IP address"
            options={ipOptions}
            placeholder={hasZone ? 'Select an IP address from this subnet' : 'Assign this prefix to a zone first'}
            disabled={!hasZone || readOnly}
          />

          {readOnly && <p className="text-muted-foreground text-sm">{readOnlyNote}</p>}

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">Zone controller bindings</span>
              {!readOnly && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canAddZctrl}
                  onClick={() => append({ bridgeId: '', iface: '' })}
                >
                  <Plus className="mr-2 h-4 w-4" />
                  Add zone controller
                </Button>
              )}
            </div>

            {fields.length === 0 && (
              <p className="text-muted-foreground text-sm">
                {!hasZone
                  ? 'Assign this prefix to a zone first.'
                  : readOnly
                    ? 'No zone controllers bound yet.'
                    : 'No zone controllers bound yet — add one to advertise the VIP on it.'}
              </p>
            )}

            {fields.map((field, index) => (
              <div key={field.id} className="flex items-end gap-2 rounded-lg border p-3">
                <div className="grid flex-1 grid-cols-2 gap-3">
                  <FormSelect
                    control={control}
                    name={`bindings.${index}.bridgeId`}
                    label="Zone Controller"
                    options={zctrlOptionsFor(index)}
                    placeholder="Select a zone controller"
                    onValueChange={() => setValue(`bindings.${index}.iface`, '')}
                    disabled={!hasZone || readOnly}
                  />
                  <FormSelect
                    control={control}
                    name={`bindings.${index}.iface`}
                    label="Interface"
                    options={ifaceOptionsFor(index)}
                    placeholder={watchedBindings[index]?.bridgeId ? 'Select a NIC' : 'Pick a zone controller first'}
                    disabled={!hasZone || readOnly || !watchedBindings[index]?.bridgeId}
                  />
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => void removeBinding(index)}
                  aria-label="Remove zone controller binding"
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            ))}
          </div>

          <div className="flex gap-2 pt-2">
            {!readOnly && (
              <FormSubmitButton control={control} pending={pending} disabled={!hasZone}>
                Save
              </FormSubmitButton>
            )}
            {currentVrrpVipId && (
              <Button type="button" variant="outline" onClick={handleClear} disabled={pending}>
                Clear
              </Button>
            )}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
