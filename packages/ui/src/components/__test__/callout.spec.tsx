import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Callout } from '../callout';

describe('Callout', () => {
  it('announces danger as an alert with an icon by default', () => {
    render(<Callout>Payment failed</Callout>);
    const callout = screen.getByRole('alert');
    expect(callout).toHaveTextContent('Payment failed');
    expect(callout.querySelector('svg')).not.toBeNull();
  });

  it('announces success and warning as status', () => {
    render(
      <>
        <Callout tone="success">Saved</Callout>
        <Callout tone="warning">Expiring</Callout>
      </>,
    );
    expect(screen.getAllByRole('status').map((node) => node.textContent)).toEqual(['Saved', 'Expiring']);
  });

  it('gives info no live role unless one is passed', () => {
    const { rerender } = render(<Callout tone="info">Heads up</Callout>);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();

    rerender(
      <Callout tone="info" role="status">
        Heads up
      </Callout>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Heads up');
  });

  it('hides the icon and keeps the class name', () => {
    render(
      <Callout icon={false} className="mb-6">
        No icon
      </Callout>,
    );
    const callout = screen.getByRole('alert');
    expect(callout.querySelector('svg')).toBeNull();
    expect(callout).toHaveClass('mb-6');
  });
});
