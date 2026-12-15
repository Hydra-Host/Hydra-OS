import type { OperatorOrganizationsType } from '@repo/api-client';
import { Combobox } from '@repo/ui/components/combobox';
import { Skeleton } from '@repo/ui/components/skeleton';
import { useOperatorOrganizations } from '../hooks/use-operator-organizations';

export function OperatorOrganizationPicker({
  type,
  value,
  onChange,
  placeholder = 'Select organization...',
  triggerClassName,
  contentClassName,
  skeletonClassName,
}: {
  type?: OperatorOrganizationsType;
  value: string | undefined;
  onChange(organizationId: string): void;
  placeholder?: string;
  triggerClassName?: string;
  contentClassName?: string;
  skeletonClassName?: string;
}) {
  const { options, isPending, error } = useOperatorOrganizations(type);
  if (isPending) return <Skeleton className={skeletonClassName} />;
  return (
    <Combobox
      options={options}
      value={value}
      setValue={onChange}
      placeholder={placeholder}
      disabled={error != null}
      triggerClassName={triggerClassName}
      contentClassName={contentClassName}
    />
  );
}
