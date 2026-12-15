import type { OrganizationContactOption } from '@repo/api-client';
import { Button } from '@repo/ui/components/button';
import { FormCheckbox } from '@repo/ui/form/form-checkbox';
import { FormCombobox } from '@repo/ui/form/form-combobox';
import { FormInput } from '@repo/ui/form/form-input';
import { FormPhoneInput } from '@repo/ui/form/form-phone-input';
import { FormSelect } from '@repo/ui/form/form-select';
import { Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useFormContext, useWatch, type Control, type FieldValues } from 'react-hook-form';
import { mergeWithSelected, pagedSearchEmptyMessage } from '../hooks/use-paged-search';

const CONTACT_TYPE_OPTIONS = [
  { label: 'Main', value: 'Main' },
  { label: 'Technical', value: 'Technical' },
];

export function ZoneCreateContactCard({
  control,
  index,
  options,
  takenIds,
  canRemove,
  onRemove,
  contactsLoading,
  contactsError,
  organizationSelected,
  listedOptions,
  contactSearchValue,
  onContactSearchChange,
  contactsFetching = false,
  contactsDebouncing = false,
}: {
  control: Control<FieldValues>;
  index: number;
  /** Every directory contact known for the organization; resolves the selected contact's title and phone. */
  options: readonly OrganizationContactOption[];
  takenIds: readonly string[];
  canRemove: boolean;
  onRemove: () => void;
  contactsLoading: boolean;
  contactsError: boolean;
  organizationSelected: boolean;
  /** Server-search results to list in the picker. Omit for client-side filtering over `options`. */
  listedOptions?: readonly OrganizationContactOption[];
  contactSearchValue?: string;
  onContactSearchChange?: (value: string) => void;
  /** True while a server-side contact search request is in flight. */
  contactsFetching?: boolean;
  /** True while the typed contact search has not yet been sent. */
  contactsDebouncing?: boolean;
}) {
  const form = useFormContext();
  const source = useWatch({ control, name: `contacts.${index}.source` });
  const existingContactId = useWatch({ control, name: `contacts.${index}.existingContactId` });
  const selected = options.find((option) => option.id === existingContactId);
  const selectedId = typeof existingContactId === 'string' ? existingContactId : '';
  const selectedTitle = selected?.title;
  const selectedPhone = selected?.phone;

  useEffect(() => {
    if (!selectedId) return;
    if (selectedTitle?.trim()) form.setValue(`contacts.${index}.title`, '');
    if (selectedPhone?.trim()) form.setValue(`contacts.${index}.phone`, '');
  }, [form, index, selectedId, selectedPhone, selectedTitle]);

  const [localSearch, setLocalSearch] = useState('');
  const serverSearch = listedOptions !== undefined;
  const searchText = (contactSearchValue ?? localSearch).trim();
  const listed = listedOptions ?? options;
  const available = mergeWithSelected([...listed], selected).filter(
    (option) => option.id === selectedId || !takenIds.includes(option.id),
  );
  const needsTitle = source === 'existing' && selected !== undefined && !selected.title?.trim();
  const needsPhone = source === 'existing' && selected !== undefined && !selected.phone?.trim();
  const knownTitle = selected?.title?.trim() ?? '';
  const knownPhone = selected?.phone?.trim() ?? '';
  let contactPlaceholder = 'Select a contact';
  if (!organizationSelected) contactPlaceholder = 'Select an organization first';
  else if (contactsError) contactPlaceholder = 'Could not load contacts';
  else if (contactsLoading) contactPlaceholder = 'Loading contacts';
  const searchPending = contactsFetching || contactsDebouncing;
  // A search that misses on a non-empty directory reads differently from an organization with no contacts.
  const searchMissed = !searchPending && searchText.length > 0 && (options.length > 0 || listed.length > 0);

  return (
    <div className="space-y-4 rounded-lg border p-4">
      <div className="flex items-center justify-between">
        <h4 className="text-sm font-medium">Contact {index + 1}</h4>
        {canRemove && (
          <Button type="button" variant="ghost" size="sm" onClick={onRemove} aria-label={`Remove contact ${index + 1}`}>
            <Trash2 className="h-4 w-4" />
          </Button>
        )}
      </div>
      <FormSelect
        control={control}
        name={`contacts.${index}.source`}
        label="Contact"
        options={[
          { label: 'New contact', value: 'new' },
          { label: 'Existing contact', value: 'existing', disabled: !organizationSelected },
        ]}
        onValueChange={(value) => {
          if (value === 'existing') {
            form.setValue(`contacts.${index}.name`, '');
            form.setValue(`contacts.${index}.email`, '');
            form.setValue(`contacts.${index}.title`, '');
            form.setValue(`contacts.${index}.phone`, '');
            return;
          }
          form.setValue(`contacts.${index}.existingContactId`, '');
        }}
      />
      {source === 'existing' ? (
        <FormCombobox
          control={control}
          name={`contacts.${index}.existingContactId`}
          label="Organization contact"
          placeholder={contactPlaceholder}
          searchPlaceholder="Search contacts"
          emptyMessage={
            searchPending
              ? pagedSearchEmptyMessage('contacts', contactsFetching, contactsDebouncing)
              : contactsError
                ? 'Could not load contacts'
                : searchMissed
                  ? 'No contacts found'
                  : 'No contacts in this organization'
          }
          description={contactsError ? 'Could not load contacts. Please try again.' : undefined}
          disabled={!organizationSelected || contactsLoading}
          allowDeselect={false}
          shouldFilter={!serverSearch}
          searchValue={contactSearchValue}
          onSearchChange={(value) => {
            setLocalSearch(value);
            onContactSearchChange?.(value);
          }}
          options={available.map((option) => ({
            value: option.id,
            label: option.name,
            description: option.email,
          }))}
        />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-4">
            <FormInput control={control} name={`contacts.${index}.name`} label="Full Name" placeholder="John Doe" />
            <FormInput control={control} name={`contacts.${index}.title`} label="Title" placeholder="Site Manager" />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <FormInput
              control={control}
              name={`contacts.${index}.email`}
              label="Email"
              type="email"
              placeholder="john@example.com"
            />
            <FormPhoneInput control={control} name={`contacts.${index}.phone`} label="Phone" defaultCountry="US" />
          </div>
        </>
      )}
      {source === 'existing' && selected && !needsTitle && !needsPhone && (
        <p className="text-muted-foreground text-sm">
          {selected.title} · {selected.phone}
        </p>
      )}
      {needsTitle && knownPhone && <p className="text-muted-foreground text-sm">{knownPhone}</p>}
      {needsPhone && knownTitle && <p className="text-muted-foreground text-sm">{knownTitle}</p>}
      {needsTitle && (
        <FormInput
          control={control}
          name={`contacts.${index}.title`}
          label="Title"
          placeholder="Site Manager"
          description="This contact has no title. Add one for this zone."
        />
      )}
      {needsPhone && (
        <FormPhoneInput
          control={control}
          name={`contacts.${index}.phone`}
          label="Phone"
          defaultCountry="US"
          description="This contact has no phone. Add one for this zone."
        />
      )}
      <div className="grid grid-cols-2 gap-4">
        <FormSelect
          control={control}
          name={`contacts.${index}.contactType`}
          label="Contact Type"
          options={CONTACT_TYPE_OPTIONS}
        />
        <div className="flex items-end pb-2">
          <FormCheckbox
            control={control}
            name={`contacts.${index}.isShippingContact`}
            label="Shipping contact"
            description="Receives shipping-related communications"
          />
        </div>
      </div>
    </div>
  );
}
