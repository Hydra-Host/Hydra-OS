// The organization picker on a mocked hook: the skeleton while the query is pending, the options and the
// class names it passes on, and the id it reports on a choice.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const useOperatorOrganizations = vi.fn();

vi.mock('../../hooks/use-operator-organizations', () => ({
  useOperatorOrganizations: (...args: unknown[]) => useOperatorOrganizations(...args),
}));

import { OperatorOrganizationPicker } from '../operator-organization-picker';

const LOADED = {
  organizations: [
    { id: 'org-1', name: 'Acme Supply' },
    { id: 'org-2', name: 'Borealis' },
  ],
  options: [
    { value: 'org-1', label: 'Acme Supply' },
    { value: 'org-2', label: 'Borealis' },
  ],
  isPending: false,
  error: null,
};

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView = vi.fn();
  useOperatorOrganizations.mockReturnValue(LOADED);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('OperatorOrganizationPicker', () => {
  it('shows a skeleton with its class name while the query is pending', () => {
    useOperatorOrganizations.mockReturnValue({ organizations: [], options: [], isPending: true, error: null });
    const { container } = render(
      <OperatorOrganizationPicker value={undefined} onChange={vi.fn()} skeletonClassName="h-12 w-[220px]" />,
    );

    expect(screen.queryByRole('combobox')).toBeNull();
    expect(container.querySelector('.h-12')).not.toBeNull();
  });

  it('asks the hook for the type it was given', () => {
    render(<OperatorOrganizationPicker type="supply" value={undefined} onChange={vi.fn()} />);

    expect(useOperatorOrganizations).toHaveBeenCalledWith('supply');
  });

  it('disables the combobox when the organizations failed to load', () => {
    useOperatorOrganizations.mockReturnValue({ ...LOADED, organizations: [], options: [], error: { status: 403 } });
    render(<OperatorOrganizationPicker value={undefined} onChange={vi.fn()} />);

    expect(screen.getByRole('combobox')).toBeDisabled();
  });

  it('enables the combobox when the organizations loaded', () => {
    render(<OperatorOrganizationPicker value={undefined} onChange={vi.fn()} />);

    expect(screen.getByRole('combobox')).toBeEnabled();
  });

  it('shows the placeholder with no value and the name of the chosen organization', () => {
    const { rerender } = render(
      <OperatorOrganizationPicker value={undefined} onChange={vi.fn()} placeholder="Pick one" />,
    );
    expect(screen.getByRole('combobox')).toHaveTextContent('Pick one');

    rerender(<OperatorOrganizationPicker value="org-2" onChange={vi.fn()} placeholder="Pick one" />);
    expect(screen.getByRole('combobox')).toHaveTextContent('Borealis');
  });

  it('passes the trigger class name to the combobox', () => {
    render(<OperatorOrganizationPicker value={undefined} onChange={vi.fn()} triggerClassName="w-[220px]" />);

    expect(screen.getByRole('combobox')).toHaveClass('w-[220px]');
  });

  it('reports the id of the organization that was chosen', () => {
    const onChange = vi.fn();
    render(<OperatorOrganizationPicker value={undefined} onChange={onChange} />);

    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByText('Acme Supply'));

    expect(onChange).toHaveBeenCalledWith('org-1');
  });
});
