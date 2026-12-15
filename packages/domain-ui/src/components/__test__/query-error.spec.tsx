// A failed query shows a permission message for a 403 and the API message for each other error.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { QueryError } from '../query-error';

describe('QueryError', () => {
  afterEach(cleanup);

  it('names the resource in a permission message for a 403', () => {
    render(<QueryError error={{ status: 403, body: { message: 'Forbidden' } }} resource="invoices" />);
    expect(screen.getByText('Permission denied')).toBeTruthy();
    expect(screen.getByText(/permission to view invoices/)).toBeTruthy();
    expect(screen.queryByText('Failed to load invoices')).toBeNull();
  });

  it('shows the API message for an error that is not a 403', () => {
    render(<QueryError error={{ status: 500, body: { message: 'database is down' } }} resource="invoices" />);
    expect(screen.getByText('Failed to load invoices')).toBeTruthy();
    expect(screen.getByText('database is down')).toBeTruthy();
  });

  it('shows a fallback message for an error with no message', () => {
    render(<QueryError error={undefined} resource="invoices" />);
    expect(screen.getByText('An unknown error occurred loading invoices.')).toBeTruthy();
  });
});
