import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DeleteEntityDialog } from '../delete-entity-dialog';

function renderDialog(props: Partial<Parameters<typeof DeleteEntityDialog>[0]> = {}) {
  const onConfirm = vi.fn();
  const onOpenChange = vi.fn();
  render(
    <DeleteEntityDialog
      open
      onOpenChange={onOpenChange}
      title="Delete rack role"
      description="This cannot be undone."
      pending={false}
      onConfirm={onConfirm}
      {...props}
    />,
  );
  return { onConfirm, onOpenChange };
}

describe('DeleteEntityDialog', () => {
  afterEach(cleanup);

  it('confirms through the destructive button', () => {
    const { onConfirm } = renderDialog();

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('shows the pending label and disables both actions while the request runs', () => {
    renderDialog({ pending: true });

    expect(screen.getByRole('button', { name: 'Deleting...' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  });

  it('disables the confirm button while the entity is still referenced', () => {
    const { onConfirm } = renderDialog({ blocked: true });

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('does not close while pending', () => {
    const { onOpenChange } = renderDialog({ pending: true });

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
