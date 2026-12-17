// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BulkDecommissionDialog } from '../bulk-decommission-dialog';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

const ITEMS = [
  { id: 'a', name: 'brush-a' },
  { id: 'b', name: 'brush-b' },
];

function renderDialog(body: { succeeded: number; failed: Array<{ id: string; message: string }>; requested: number }) {
  const mutateAsync = vi.fn().mockResolvedValue({ status: 200, body });
  const onSuccess = vi.fn();
  const queryClient = new QueryClient();
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue();
  render(
    <QueryClientProvider client={queryClient}>
      <BulkDecommissionDialog
        items={ITEMS}
        entityLabel={{ singular: 'rack brush', plural: 'rack brushes' }}
        queryKey={['rack-brushes']}
        isPending={false}
        mutateAsync={mutateAsync}
        onClose={vi.fn()}
        onSuccess={onSuccess}
      />
    </QueryClientProvider>,
  );
  return { mutateAsync, onSuccess, invalidate };
}

describe('BulkDecommissionDialog', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('submits every id, refreshes the list and reports full success', async () => {
    const { mutateAsync, onSuccess, invalidate } = renderDialog({ succeeded: 2, failed: [], requested: 2 });

    fireEvent.click(screen.getByRole('button', { name: 'Decommission 2 rack brushes' }));

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(mutateAsync).toHaveBeenCalledWith({ body: { ids: ['a', 'b'] } });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['rack-brushes'] });
    expect(toast.success).toHaveBeenCalledWith('Decommissioned 2 rack brushes');
  });

  it('warns on a partial result and keeps the selection when everything failed', async () => {
    const partial = renderDialog({ succeeded: 1, failed: [{ id: 'b', message: 'nope' }], requested: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Decommission 2 rack brushes' }));
    await waitFor(() => expect(partial.onSuccess).toHaveBeenCalledOnce());
    expect(toast.warning).toHaveBeenCalledWith('Decommissioned 1 / 2; 1 failed.');
    cleanup();

    const none = renderDialog({ succeeded: 0, failed: [{ id: 'a', message: 'x' }], requested: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Decommission 2 rack brushes' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Decommission failed: all 2 requests failed.'));
    expect(none.onSuccess).not.toHaveBeenCalled();
  });
});
