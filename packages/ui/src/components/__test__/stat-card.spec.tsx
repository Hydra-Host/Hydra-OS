import { fireEvent, render, screen } from '@testing-library/react';
import { Building2 } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';

import { StatCard } from '../stat-card';

describe('StatCard', () => {
  it('is a button named by its count and label when clickable', () => {
    const onClick = vi.fn();
    render(<StatCard icon={<Building2 />} label="Organizations" count={1204} onClick={onClick} />);
    const button = screen.getByRole('button', { name: /1,204.*Organizations/ });
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('is not a button without onClick', () => {
    render(<StatCard icon={<Building2 />} label="Organizations" count={3} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('3')).toBeInTheDocument();
  });

  it('shows a dash for an unknown count', () => {
    render(<StatCard icon={<Building2 />} label="Organizations" count={null} />);
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('hides the count while loading', () => {
    render(<StatCard icon={<Building2 />} label="Organizations" count={7} isLoading />);
    expect(screen.queryByText('7')).toBeNull();
    expect(screen.getByText('Organizations')).toBeInTheDocument();
  });

  it('renders an eyebrow above the count', () => {
    render(<StatCard icon={<Building2 />} label="Invoices" count={2} eyebrow="LAST 30 DAYS" />);
    expect(screen.getByText('LAST 30 DAYS')).toBeInTheDocument();
  });
});
