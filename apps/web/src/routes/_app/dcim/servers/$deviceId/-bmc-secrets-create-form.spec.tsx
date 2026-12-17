// @vitest-environment jsdom
import { MutationCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => () => ({}),
  getRouteApi: () => ({}),
}));

import { CreateVersionForm } from './bmc-secrets';

const DEVICE_ID = 'f75269ec-5d7d-48b4-9792-c9128a705720';
const UNENROLLED_COPY = 'The device’s zone is not enrolled yet — its zone controller key is required to seal secrets.';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// Mirrors main.tsx: the global MutationCache.onError toasts every non-silent mutation failure.
function renderForm(onSaved = vi.fn()) {
  const globalOnError = vi.fn();
  const client = new QueryClient({
    mutationCache: new MutationCache({
      onError: (_error, _variables, _context, mutation) => {
        if (mutation.meta?.silent) return;
        globalOnError();
      },
    }),
  });
  render(
    <QueryClientProvider client={client}>
      <CreateVersionForm deviceId={DEVICE_ID} onCancel={vi.fn()} onSaved={onSaved} />
    </QueryClientProvider>,
  );
  return { globalOnError, onSaved };
}

function submit(user: string, pass: string) {
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: user } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: pass } });
  fireEvent.click(screen.getByRole('button', { name: 'Save new version' }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CreateVersionForm', () => {
  it('shows the unenrolled-zone copy inline, not the global toast, when the write answers 409', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(409, {
        statusCode: 409,
        message:
          'Cannot store secret: zone d4edebcb-65cf-4ee5-9f83-b978a7c14298 is not enrolled; cannot seal a secret to it',
        error: 'Conflict',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { globalOnError, onSaved } = renderForm();

    submit('admin', 'hunter2');

    expect(await screen.findByText(UNENROLLED_COPY)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(globalOnError).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('shows the generic failure copy for any other non-2xx', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(403, { statusCode: 403, message: 'Forbidden' })));
    const { globalOnError } = renderForm();

    submit('admin', 'hunter2');

    expect(await screen.findByText('Failed to save the credential.')).toBeInTheDocument();
    expect(globalOnError).not.toHaveBeenCalled();
  });

  it('calls onSaved on 201', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse(201, {
          version: 1,
          purpose: 'BMC',
          kind: 'USER',
          createdAt: '2026-11-03T18:16:24.690Z',
          createdBy: 'hydraos@hydraos.local',
          invalidatedAt: null,
        }),
      ),
    );
    const { onSaved } = renderForm();

    submit('admin', 'hunter2');

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(UNENROLLED_COPY)).toBeNull();
  });
});
