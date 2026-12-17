import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { RadioGroup, RadioGroupItem } from '../radio-group';

describe('RadioGroupItem', () => {
  it('centers its dot', () => {
    render(
      <RadioGroup defaultValue="a">
        <RadioGroupItem value="a" aria-label="A" />
      </RadioGroup>,
    );
    expect(screen.getByRole('radio', { name: 'A' })).toHaveClass('inline-flex', 'items-center', 'justify-center');
  });

  it('dims a disabled item through its data attribute', () => {
    render(
      <RadioGroup>
        <RadioGroupItem value="a" aria-label="A" disabled />
      </RadioGroup>,
    );
    const radio = screen.getByRole('radio', { name: 'A' });
    expect(radio).toHaveAttribute('data-disabled');
    expect(radio).toHaveClass('data-[disabled]:opacity-50', 'data-[disabled]:cursor-not-allowed');
  });
});
