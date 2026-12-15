import { fireEvent, render, screen } from '@testing-library/react';
import { createRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

Element.prototype.scrollIntoView = vi.fn();

import { Combobox, type ComboboxProps } from '../combobox';

const regions = [
  { value: 'us-east-1', label: 'us-east-1 · Ashburn' },
  { value: 'us-west-2', label: 'us-west-2 · Portland' },
];

function renderCombobox(props: Pick<ComboboxProps, 'options' | 'value'> & Partial<ComboboxProps>) {
  const { options, value, ...rest } = props;
  return render(<Combobox options={options} value={value} setValue={() => {}} placeholder="Search regions…" {...rest} />);
}

function StatefulCombobox({
  initial,
  ...props
}: Partial<ComboboxProps> & { initial: string; options?: ComboboxProps['options'] }) {
  const [value, setValue] = useState(initial);
  return (
    <Combobox
      options={props.options ?? regions}
      value={value}
      setValue={setValue}
      placeholder="Search regions…"
      {...props}
    />
  );
}

describe('Combobox trigger label', () => {
  it('keeps the picked label when server-filtered options exclude the selection', () => {
    const { rerender } = renderCombobox({ options: regions, value: 'us-west-2' });
    expect(screen.getByRole('combobox')).toHaveTextContent('us-west-2 · Portland');

    rerender(<Combobox options={[]} value="us-west-2" setValue={() => {}} placeholder="Search regions…" />);
    expect(screen.getByRole('combobox')).toHaveTextContent('us-west-2 · Portland');
  });

  it('shows the placeholder for a value whose label was never seen', () => {
    const { rerender } = renderCombobox({ options: regions, value: 'us-west-2' });
    rerender(<Combobox options={[]} value="us-east-1" setValue={() => {}} placeholder="Search regions…" />);
    expect(screen.getByRole('combobox')).toHaveTextContent('Search regions…');
  });

  it('shows the raw value when showRawValue is set and no option label is known', () => {
    renderCombobox({ options: regions, value: 'US/Central', showRawValue: true });
    expect(screen.getByRole('combobox')).toHaveTextContent('US/Central');
  });

  it('still prefers the option label over the raw value when showRawValue is set', () => {
    renderCombobox({ options: regions, value: 'us-west-2', showRawValue: true });
    expect(screen.getByRole('combobox')).toHaveTextContent('us-west-2 · Portland');
  });
});

describe('Combobox triggerRef', () => {
  it('forwards triggerRef to the trigger button', () => {
    const triggerRef = createRef<HTMLButtonElement>();
    renderCombobox({ options: regions, value: 'us-east-1', triggerRef });
    expect(triggerRef.current).toBe(screen.getByRole('combobox'));
  });
});

describe('Combobox allowDeselect', () => {
  it('clears the value when the selected item is clicked', () => {
    render(<StatefulCombobox initial="us-east-1" />);

    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: /us-east-1 · Ashburn/ }));

    expect(screen.getByRole('combobox')).toHaveTextContent('Search regions…');
  });

  it('keeps the value when the selected item is clicked and allowDeselect is false', () => {
    render(<StatefulCombobox initial="us-east-1" allowDeselect={false} />);

    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: /us-east-1 · Ashburn/ }));

    expect(screen.getByRole('combobox')).toHaveTextContent('us-east-1 · Ashburn');
  });
});
