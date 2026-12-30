import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { navigate, invalidate, useCreateMutation } = vi.hoisted(() => ({
  navigate: vi.fn(),
  invalidate: vi.fn(),
  useCreateMutation: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => options,
  useNavigate: () => navigate,
  useRouter: () => ({ invalidate }),
}));

vi.mock('~/lib/api', () => ({ tsr: { createDeploymentProject: { useMutation: useCreateMutation } } }));

import { CreateProjectRoute } from './create';

describe('CreateProjectRoute', () => {
  const mutateAsync = vi.fn();

  beforeEach(() => {
    navigate.mockReset();
    invalidate.mockReset().mockResolvedValue(undefined);
    mutateAsync.mockReset().mockResolvedValue({ status: 201 });
    useCreateMutation.mockReturnValue({ mutateAsync, isPending: false });
  });

  it('creates one project when the submit button is clicked twice', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CreateProjectRoute />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText('Project Name'), { target: { value: 'duplicate-me' } });
    const submit = screen.getByRole('button', { name: 'Create Project' });
    fireEvent.click(submit);
    fireEvent.click(submit);

    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/deployments' }));
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync).toHaveBeenCalledWith({ body: { name: 'duplicate-me' } });
  });

  it('refuses a name with a slash or a direction control and creates nothing', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CreateProjectRoute />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText('Project Name'), { target: { value: 'east/west' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Project' }));

    expect(await screen.findByText('Project name contains characters that are not allowed: /')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Project Name'), { target: { value: 'east\u2066' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Project' }));

    expect(await screen.findByText('Project name contains characters that are not allowed: U+2066')).toBeTruthy();
    expect(mutateAsync).not.toHaveBeenCalled();
  });
});
