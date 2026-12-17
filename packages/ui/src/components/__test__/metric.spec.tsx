import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Metric } from '../metric';

describe('Metric', () => {
  it('renders the value above its label', () => {
    render(<Metric value="1,204" label="SERVERS" className="extra" />);
    const value = screen.getByText('1,204');
    expect(value.tagName).toBe('STRONG');
    expect(screen.getByText('SERVERS')).toBeInTheDocument();
    expect(value.parentElement).toHaveClass('extra');
  });
});
