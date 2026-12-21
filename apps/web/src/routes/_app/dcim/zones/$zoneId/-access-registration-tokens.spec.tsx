// @vitest-environment jsdom
// The registration-token card on the zone Access tab against a stubbed client: the show-once Redis credential dialog and the mint conflict toast.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mint, toastError } = vi.hoisted(() => ({ mint: vi.fn(), toastError: vi.fn() }));

vi.mock('~/lib/api', () => ({
  tsr: {
    listZoneRegistrationTokens: {
      useQuery: () => ({ data: { status: 200, body: [] }, isPending: false, isError: false, error: null }),
    },
    mintZoneRegistrationToken: { useMutation: () => ({ mutateAsync: mint, isPending: false }) },
    invalidateZoneRegistrationToken: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
  },
}));
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }));
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => (options: { component: ComponentType }) => ({ options }),
  useBlocker: () => undefined,
}));

import { RegistrationTokensCard } from './access';

const ZONE_ID = '11111111-1111-4111-8111-111111111111';
const MINTED = {
  token: 'raw-token',
  tokenId: '22222222-2222-4222-8222-222222222222',
  zoneId: ZONE_ID,
  expiresAt: '2026-12-02T00:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z',
  createdById: 'owner-user',
};

function renderCard() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RegistrationTokensCard zoneId={ZONE_ID} zoneName="alpha" />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Mint registration token' }));
}

beforeEach(() => {
  mint.mockReset();
  toastError.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('RegistrationTokensCard mint', () => {
  it('keeps the redis credential dialog closed while the token dialog is open and opens it once the token is dismissed', async () => {
    mint.mockResolvedValue({
      status: 201,
      body: { ...MINTED, redisCredential: { username: `brokkr-spoke-${ZONE_ID}`, password: 'plaintext-pass' } },
    });
    renderCard();

    expect(await screen.findByText('Registration token minted')).toBeTruthy();
    expect(screen.queryByText('Zone Redis credential')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    expect(await screen.findByText('Zone Redis credential')).toBeTruthy();
    expect(screen.getByText('plaintext-pass')).toBeTruthy();
  });

  it('opens no credential dialog when the minted token carries none', async () => {
    mint.mockResolvedValue({ status: 201, body: MINTED });
    renderCard();

    expect(await screen.findByText('Registration token minted')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    await vi.waitFor(() => expect(screen.queryByText('Registration token minted')).toBeNull());
    expect(screen.queryByText('Zone Redis credential')).toBeNull();
  });

  it('toasts the hub message when the zone is pending approval', async () => {
    mint.mockRejectedValue({
      status: 409,
      body: { statusCode: 409, message: 'Zone is pending approval', error: 'Conflict' },
    });
    renderCard();

    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith('Zone is pending approval'));
    expect(screen.queryByText('Registration token minted')).toBeNull();
  });

  it('falls back to the generic toast when the mint throws', async () => {
    mint.mockRejectedValue(new Error('network'));
    renderCard();

    await vi.waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('Could not mint a registration token. Please try again.'),
    );
  });
});
