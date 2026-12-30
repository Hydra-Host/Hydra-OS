import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getObjectTags, replaceMutateAsync, capturedOnSave } = vi.hoisted(() => ({
  getObjectTags: vi.fn(),
  replaceMutateAsync: vi.fn(),
  capturedOnSave: { current: null as ((tagIds: string[]) => Promise<unknown>) | null },
}));

vi.mock('~/lib/api', () => ({
  tsr: {
    getObjectTags: { useQuery: getObjectTags },
    replaceObjectTags: {
      useMutation: vi.fn(() => ({ mutateAsync: replaceMutateAsync })),
    },
  },
}));
vi.mock('~/hooks/use-permissions', () => ({
  usePermissions: () => ({ can: () => true, isLoading: false }),
}));
vi.mock('@repo/ui/components/staged-tag-list', () => ({
  StagedTagList: ({ onSave }: { onSave: (tagIds: string[]) => Promise<unknown> }) => {
    capturedOnSave.current = onSave;
    return null;
  },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from 'sonner';
import { TagsEditor } from '../tags-editor';

const initialData = {
  status: 200 as const,
  body: {
    assigned: [{ id: 'tag-1', name: 'prod', slug: 'prod', color: null, organizationId: 'org-1' }],
    available: [{ id: 'tag-2', name: 'gpu', slug: 'gpu', color: null, organizationId: 'org-1' }],
  },
};

describe('TagsEditor', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedOnSave.current = null;
    queryClient = new QueryClient();
    queryClient.setQueryData(['tag-objects', 'DEVICE', 'dev-1'], initialData);
    getObjectTags.mockReturnValue({ data: initialData, isPending: false });
  });

  it('toasts an error, preserves cache, and rejects when replaceObjectTags resolves with 409', async () => {
    const onSaved = vi.fn();
    replaceMutateAsync.mockResolvedValue({
      status: 409,
      body: { message: 'Concurrent tag update conflict; retry the request' },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TagsEditor objectType="DEVICE" objectId="dev-1" onSaved={onSaved} />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(capturedOnSave.current).not.toBeNull());
    await expect(capturedOnSave.current!(['tag-1', 'tag-2'])).rejects.toThrow(
      'Concurrent tag update conflict; retry the request',
    );

    expect(toast.error).toHaveBeenCalledWith('Concurrent tag update conflict; retry the request');
    expect(toast.success).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(['tag-objects', 'DEVICE', 'dev-1'])).toBe(initialData);
  });

  it('updates cache, toasts success, and calls onSaved when replaceObjectTags returns 200', async () => {
    const onSaved = vi.fn();
    const updated = {
      status: 200 as const,
      body: {
        assigned: [initialData.body.assigned[0], initialData.body.available[0]],
        available: [],
      },
    };
    replaceMutateAsync.mockResolvedValue(updated);

    render(
      <QueryClientProvider client={queryClient}>
        <TagsEditor objectType="DEVICE" objectId="dev-1" onSaved={onSaved} />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(capturedOnSave.current).not.toBeNull());
    await expect(capturedOnSave.current!(['tag-1', 'tag-2'])).resolves.toBeUndefined();

    expect(toast.success).toHaveBeenCalledWith('Tags saved');
    expect(toast.error).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(['tag-objects', 'DEVICE', 'dev-1'])).toEqual(updated);
  });
});
