import { useId } from 'react';
import { Controller, useWatch, type Control, type FieldValues, type Path } from 'react-hook-form';
import { Field, FieldDescription, FieldError, FieldLabel } from '../field';
import { Input } from '../input';

interface FormNumberInputProps<T extends FieldValues> extends Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'name' | 'type' | 'value' | 'onChange'
> {
  control: Control<T>;
  name: Path<T>;
  label: string;
  labelRight?: React.ReactNode;
  description?: string;
  /** Render the label `sr-only`, for table rows with one shared column header. */
  hideLabel?: boolean;
}

function FormNumberInput<T extends FieldValues>({
  control,
  name,
  label,
  labelRight,
  description,
  hideLabel,
  className,
  ...inputProps
}: FormNumberInputProps<T>) {
  const id = useId();
  // field.value falls back to the mount-time default once cleared to undefined; useWatch with no default does not
  const value = useWatch({ control, name });
  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState }) => {
        const fieldLabel = (
          <FieldLabel htmlFor={id} className={hideLabel ? 'sr-only' : undefined}>
            {label}
          </FieldLabel>
        );
        return (
          <Field data-invalid={fieldState.invalid} className={className}>
            {labelRight ? (
              <div className="flex items-center">
                {fieldLabel}
                <div className="ml-auto">{labelRight}</div>
              </div>
            ) : (
              fieldLabel
            )}
            <Input
              {...inputProps}
              id={id}
              type="number"
              name={field.name}
              ref={field.ref}
              onBlur={field.onBlur}
              value={value ?? ''}
              onChange={(e) => field.onChange(e.target.value === '' ? undefined : e.target.valueAsNumber)}
              aria-invalid={fieldState.invalid}
            />
            {description && <FieldDescription>{description}</FieldDescription>}
            {fieldState.invalid && <FieldError errors={[fieldState.error]} />}
          </Field>
        );
      }}
    />
  );
}

export { FormNumberInput };
