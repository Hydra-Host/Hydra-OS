import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { useForm, type UseFormReturn } from 'react-hook-form';
import { describe, expect, it } from 'vitest';
import { FormNumberInput } from '../form-number-input';

type Values = { count?: number };

function Harness({
  initial,
  onForm,
  labelRight,
}: {
  initial: Values;
  onForm: (form: UseFormReturn<Values>) => void;
  labelRight?: ReactNode;
}) {
  const form = useForm<Values>({ defaultValues: initial });
  onForm(form);
  return <FormNumberInput control={form.control} name="count" label="Count" labelRight={labelRight} />;
}

function renderInput(initial: Values) {
  let form!: UseFormReturn<Values>;
  render(<Harness initial={initial} onForm={(f) => (form = f)} />);
  return { input: screen.getByLabelText('Count') as HTMLInputElement, form: () => form };
}

// a cleared field the input kept showing would be saved blank while the operator still sees the old number
describe('FormNumberInput', () => {
  it('shows a field loaded with a value as blank once cleared, matching the undefined it stores', () => {
    const { input, form } = renderInput({ count: 90 });

    fireEvent.change(input, { target: { value: '' } });

    expect(input.value).toBe('');
    expect(form().getValues('count')).toBeUndefined();
  });

  it('shows blank after a reset that clears a field loaded with a value', () => {
    const { input, form } = renderInput({ count: 90 });

    act(() => form().reset({ count: undefined }));

    expect(input.value).toBe('');
  });

  it('stores typed digits as a number', () => {
    const { input, form } = renderInput({});

    fireEvent.change(input, { target: { value: '42' } });

    expect(input.value).toBe('42');
    expect(form().getValues('count')).toBe(42);
  });

  it('shows the content beside the label and keeps the label on the input', () => {
    render(<Harness initial={{}} onForm={() => undefined} labelRight={<span>Required</span>} />);

    expect(screen.getByText('Required')).toBeInTheDocument();
    expect(screen.getByLabelText('Count')).toBeInstanceOf(HTMLInputElement);
  });

  it('shows nothing beside the label when no content is given', () => {
    renderInput({});

    expect(screen.queryByText('Required')).toBeNull();
  });
});
