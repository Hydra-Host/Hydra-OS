import { useId, useState } from 'react';
import { Controller, type Control, type FieldValues, type Path } from 'react-hook-form';
import { Field, FieldDescription, FieldError, FieldLabel } from '../field';
import { Input } from '../input';
import { PasswordRevealToggle } from './password-reveal-toggle';

interface FormInputProps<T extends FieldValues> extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'name'> {
  control: Control<T>;
  name: Path<T>;
  label: string;
  labelRight?: React.ReactNode;
  description?: string;
  /** Render the label `sr-only`, for table rows with one shared column header. Out of flow, so it adds no row height. */
  hideLabel?: boolean;
  /** With `type="password"`, adds a button that toggles the value visible so it can be checked before saving. */
  revealable?: boolean;
  /** A problem found outside the form's own validation; shown like a field error without blocking submit. */
  error?: string;
}

function FormInput<T extends FieldValues>({
  control,
  name,
  label,
  labelRight,
  description,
  hideLabel,
  revealable,
  error,
  className,
  ...inputProps
}: FormInputProps<T>) {
  const id = useId();
  const [revealed, setRevealed] = useState(false);
  const canReveal = revealable && inputProps.type === 'password';
  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState }) => {
        const invalid = fieldState.invalid || !!error;
        const fieldLabel = (
          <FieldLabel htmlFor={id} className={hideLabel ? 'sr-only' : undefined}>
            {label}
          </FieldLabel>
        );
        return (
          <Field data-invalid={invalid} className={className}>
            {labelRight ? (
              <div className="flex items-center">
                {fieldLabel}
                <div className="ml-auto">{labelRight}</div>
              </div>
            ) : (
              fieldLabel
            )}
            {canReveal ? (
              <div className="relative">
                <Input
                  {...field}
                  {...inputProps}
                  type={revealed ? 'text' : 'password'}
                  className="pr-10"
                  id={id}
                  aria-invalid={invalid}
                />
                <PasswordRevealToggle revealed={revealed} onToggle={() => setRevealed((prev) => !prev)} />
              </div>
            ) : (
              <Input {...field} {...inputProps} id={id} aria-invalid={invalid} />
            )}
            {description && <FieldDescription>{description}</FieldDescription>}
            {invalid && <FieldError errors={[fieldState.error ?? { message: error }]} />}
          </Field>
        );
      }}
    />
  );
}

export { FormInput };
