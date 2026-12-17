// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => () => ({}),
  getRouteApi: () => ({}),
}));

import { SecretView } from './bmc-secrets';

const DEVICE_ID = 'f75269ec-5d7d-48b4-9792-c9128a705720';
const REQUEST_ID = '44444444-4444-4444-8444-444444444444';
const META = {
  version: 1,
  purpose: 'BMC',
  kind: 'USER',
  createdAt: '2026-11-03T18:16:24.690Z',
  createdBy: 'hydraos@hydraos.local',
  invalidatedAt: null,
};
const UNAVAILABLE_COPY = /Reveal unavailable/;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function stubHub(statusBody: unknown) {
  const statusPolls = vi.fn();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonResponse(202, { requestId: REQUEST_ID, status: 'pending' });
      statusPolls();
      return jsonResponse(200, statusBody);
    }),
  );
  return statusPolls;
}

function renderView() {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 1000 * 60, retry: 1 } } });
  render(
    <QueryClientProvider client={client}>
      <SecretView deviceId={DEVICE_ID} meta={META} isCurrent asJson={false} onInvalidated={vi.fn()} />
    </QueryClientProvider>,
  );
  return client;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  focusManager.setFocused(undefined);
});

describe('SecretView reveal', () => {
  it('keeps a revealed secret on screen through focus, invalidation and the client deadline', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const statusPolls = stubHub({ status: 'ready', secret: { user: 'admin', pass: 'dummy-pass' } });
    const client = renderView();

    fireEvent.click(screen.getAllByTitle('Reveal')[0]);
    expect(await screen.findByText('admin')).toBeInTheDocument();
    expect(statusPolls).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .find({ queryKey: ['server', DEVICE_ID, 'secret-reveal', REQUEST_ID] })
          ?.isDisabled(),
      ).toBe(true),
    );

    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await client.invalidateQueries();
      await vi.advanceTimersByTimeAsync(31_000);
    });

    expect(statusPolls).toHaveBeenCalledTimes(1);
    expect(screen.getByText('admin')).toBeInTheDocument();
    expect(screen.queryByText(UNAVAILABLE_COPY)).toBeNull();
  });

  it('shows the retry alert when the hub answers unavailable', async () => {
    stubHub({ status: 'unavailable', secret: null });
    renderView();

    fireEvent.click(screen.getAllByTitle('Reveal')[0]);

    expect(await screen.findByText(UNAVAILABLE_COPY)).toBeInTheDocument();
    expect(screen.queryByText('admin')).toBeNull();
  });
});
