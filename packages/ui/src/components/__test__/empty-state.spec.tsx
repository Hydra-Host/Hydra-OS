import { render, screen } from '@testing-library/react';
import { Inbox } from 'lucide-react';
import { describe, expect, it } from 'vitest';

import { EmptyState } from '../empty-state';

describe('EmptyState', () => {
  it('shows icon, title and hint', () => {
    const { container } = render(<EmptyState icon={<Inbox />} title="No invoices" hint="Invoices appear here." />);
    expect(screen.getByText('No invoices')).toBeInTheDocument();
    expect(screen.getByText('Invoices appear here.')).toBeInTheDocument();
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('renders an optional action and skips a missing hint', () => {
    const { container } = render(
      <EmptyState icon={<Inbox />} title="No invoices" action={<button type="button">Create</button>} />,
    );
    expect(screen.getByRole('button', { name: 'Create' })).toBeInTheDocument();
    expect(container.querySelector('span')).toBeNull();
  });
});
