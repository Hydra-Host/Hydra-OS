import { useId } from 'react';
import { Controller, type Control, type FieldValues, type Path } from 'react-hook-form';
import { Combobox, type ComboboxProps } from '../combobox';
import { Field, FieldDescription, FieldError, FieldLabel } from '../field';

interface FormComboboxProps<T extends FieldValues> extends Omit<ComboboxProps, 'value' | 'setValue' | 'error'> {
  control: Control<T>;
  name: Path<T>;
  label: string;
  labelRight?: React.ReactNode;
  description?: string;
  className?: string;
}

function FormCombobox<T extends FieldValues>({
  control,
  name,
  label,
  labelRight,
  description,
  className,
  ...comboboxProps
}: FormComboboxProps<T>) {
  const id = useId();
  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState }) => (
        <Field data-invalid={fieldState.invalid} className={className}>
          {labelRight ? (
            <div className="flex items-center">
              <FieldLabel htmlFor={id}>{label}</FieldLabel>
              <div className="ml-auto">{labelRight}</div>
            </div>
          ) : (
            <FieldLabel htmlFor={id}>{label}</FieldLabel>
          )}
          <Combobox
            {...comboboxProps}
            id={id}
            value={field.value}
            setValue={(val) => {
              field.onChange(val);
              field.onBlur();
            }}
            error={fieldState.invalid ? 'true' : undefined}
            triggerRef={field.ref}
          />
          {description && <FieldDescription>{description}</FieldDescription>}
          {fieldState.invalid && <FieldError errors={[fieldState.error]} />}
        </Field>
      )}
    />
  );
}

export { FormCombobox };
