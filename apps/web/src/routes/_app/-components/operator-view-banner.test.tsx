// Proves the operator banner names the view in text, not by color alone, and labels itself for assistive tech.
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { OperatorViewBanner } from './operator-view-banner';

describe('OperatorViewBanner', () => {
  it('shows the chip text and the staff-view hint under an accessible label', () => {
    render(<OperatorViewBanner />);

    const banner = screen.getByRole('group', { name: 'Operator view' });
    expect(banner).toHaveTextContent('Operator');
    expect(banner).toHaveTextContent('staff view');
    expect(banner).toHaveAttribute('data-operator-view-banner');
  });

  it('hides the shield icon from assistive tech', () => {
    const { container } = render(<OperatorViewBanner />);

    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });
});
