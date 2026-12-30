import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { render, screen } from '@testing-library/react';
import { Warehouse } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';

import { DetailSection, SummaryRow } from '../detail-section';
import { LinkChip } from '../link-chip';

window.scrollTo = vi.fn();

describe('SummaryRow', () => {
  it.each([null, undefined, ''])('renders the em dash for %j', (value) => {
    render(<SummaryRow label="Serial">{value}</SummaryRow>);
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('renders zero as a value', () => {
    render(<SummaryRow label="Count">{0}</SummaryRow>);
    expect(screen.getByText('0')).toBeInTheDocument();
  });

  it('pairs the label and the value as a term and its definition', () => {
    render(<SummaryRow label="Serial">S1</SummaryRow>);
    expect(screen.getByRole('term')).toHaveTextContent('Serial');
    expect(screen.getByRole('definition')).toHaveTextContent('S1');
  });

  it('shades odd rows', () => {
    render(<SummaryRow label="Serial">S1</SummaryRow>);
    expect(screen.getByText('Serial').parentElement).toHaveClass('odd:bg-foreground/4');
  });

  it('lets a long value shrink and wrap inside the row', () => {
    render(<SummaryRow label="Serial">S1</SummaryRow>);
    expect(screen.getByRole('definition')).toHaveClass('min-w-0', 'break-words');
  });

  it('renders a link chip in its value as plain linked text', async () => {
    const rootRoute = createRootRoute({
      component: () => (
        <SummaryRow label="Zone">
          <LinkChip to="/zones/$id" params={{ id: 'z1' }} icon={Warehouse} label="us-east" />
        </SummaryRow>
      ),
    });
    const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ['/'] }) });
    render(<RouterProvider router={router} />);

    const link = await screen.findByRole('link', { name: 'us-east' });
    expect(link).toHaveAttribute('href', '/zones/z1');
    expect(link).not.toHaveClass('border');
    expect(link.querySelector('svg')).toBeNull();
  });
});

describe('DetailSection', () => {
  it('groups its rows apart from the heading so the first row is the first child', () => {
    render(
      <DetailSection icon={Warehouse} title="Location">
        <SummaryRow label="Zone">us-east</SummaryRow>
      </DetailSection>,
    );
    const row = screen.getByText('Zone').parentElement;
    expect(row?.previousElementSibling).toBeNull();
  });
});
