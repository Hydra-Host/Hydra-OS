// @vitest-environment jsdom
// The UFM panel renders the lab's view of ufm-sim (off, unreadable, partitions with members) and sends its toggles.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UfmSimState, UfmSimView } from '@/contract';

type Mutate = (input: { body: unknown }, opts: { onSuccess: (res: { status: number; body: unknown }) => void }) => void;

const mocks = vi.hoisted(() => ({
  view: vi.fn(),
  addFault: vi.fn<Mutate>(),
  clearFaults: vi.fn<Mutate>(),
  setMode: vi.fn<Mutate>(),
  toastError: vi.fn(),
  refetch: vi.fn(),
  addPending: false,
}));

vi.mock('@/lib/api', () => ({
  tsr: {
    getUfmSim: { useQuery: mocks.view },
    addUfmFault: { useMutation: () => ({ mutate: mocks.addFault, isPending: mocks.addPending }) },
    clearUfmFaults: { useMutation: () => ({ mutate: mocks.clearFaults, isPending: false }) },
    setUfmCreateConflict: { useMutation: () => ({ mutate: mocks.setMode, isPending: false }) },
  },
}));
vi.mock('@/lib/use-poll', () => ({ usePoll: () => false }));
vi.mock('@/lib/toast', () => ({ useToast: () => ({ error: mocks.toastError, success: vi.fn() }) }));

import { FAULT_PRESETS, UfmPage } from '@/features/ufm/ufm-page';

const STATE: UfmSimState = {
  version: '6.25.1-7',
  createConflict: 'conflict',
  partitions: [
    {
      pkey: '0x1000',
      members: [
        { guid: '525400bc00010000', membership: 'full', index0: true },
        { guid: '525400bc00020000', membership: 'limited', index0: false },
      ],
    },
  ],
  faults: [{ id: 1, scope: 'writes', status: 503, latencyMs: null, remaining: 2 }],
  requests: [
    {
      at: '2026-11-02T10:00:01.000Z',
      method: 'POST',
      path: '/ufmRest/resources/pkeys',
      status: 503,
      durationMs: 4,
      faultId: 1,
    },
  ],
};

function showing(view: UfmSimView): void {
  mocks.view.mockReturnValue({
    data: { status: 200, body: view },
    error: null,
    isPending: false,
    refetch: mocks.refetch,
  });
}

beforeEach(() => {
  showing({ available: true, enabled: true, url: 'https://127.0.0.1:9443', state: STATE, readError: null });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.addPending = false;
});

describe('UfmPage', () => {
  it('explains how to turn the sim on when the stack runs without it', () => {
    showing({ available: true, enabled: false, url: null, state: null, readError: null });
    render(<UfmPage />);
    expect(screen.getByTestId('ufm-off').textContent).toContain('ufmSim.enable = true');
    expect(screen.queryByText('clear faults')).toBeNull();
  });

  it('names the missing ufm plugin in a tree without it', () => {
    showing({ available: false, enabled: false, url: null, state: null, readError: null });
    render(<UfmPage />);
    expect(screen.getByTestId('ufm-off').textContent).toContain('needs the ufm plugin');
    expect(screen.getByTestId('ufm-off').textContent).not.toContain('ufmSim.enable = true');
  });

  it('shows an unreadable sim', () => {
    showing({
      available: true,
      enabled: true,
      url: 'https://127.0.0.1:9443',
      state: null,
      readError: 'connect ECONNREFUSED',
    });
    render(<UfmPage />);
    expect(screen.getByText(/ufm-sim unreadable — connect ECONNREFUSED/)).toBeTruthy();
  });

  it('lists each P_Key with its member GUIDs, membership and index0', () => {
    render(<UfmPage />);
    const rows = screen.getAllByTestId('ufm-partition-row').map((row) => row.textContent);
    expect(rows).toEqual(['0x1000525400bc00010000fullyes', '525400bc00020000limitedno']);
    expect(screen.getByTestId('ufm-faults').textContent).toBe('writes: HTTP 503 (2 left)');
    expect(screen.getByTestId('ufm-request-row').textContent).toContain('503 (fault)');
    expect(screen.getByTestId('ufm-create-conflict').textContent).toBe('400 (conflict)');
  });

  it('sends a fault preset, clears faults and switches the create mode', () => {
    render(<UfmPage />);
    fireEvent.click(screen.getByText(FAULT_PRESETS[0].label));
    expect(mocks.addFault.mock.calls[0]?.[0]).toEqual({ body: { scope: 'writes', status: 503, times: 3 } });
    fireEvent.click(screen.getByText('clear faults'));
    expect(mocks.clearFaults.mock.calls[0]?.[0]).toEqual({ body: {} });
    fireEvent.click(screen.getByText('switch to upsert'));
    expect(mocks.setMode.mock.calls[0]?.[0]).toEqual({ body: { mode: 'upsert' } });
  });

  it('disables every toggle while one is in flight, so a second click cannot race it', () => {
    mocks.addPending = true;
    render(<UfmPage />);
    const button = (label: string) => screen.getByText(label).closest('button');
    for (const preset of FAULT_PRESETS) expect(button(preset.label)).toHaveProperty('disabled', true);
    expect(button('clear faults')).toHaveProperty('disabled', true);
    expect(button('switch to upsert')).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByText('switch to upsert'));
    expect(mocks.setMode).not.toHaveBeenCalled();
  });

  it('toasts the lab error when a toggle is refused', () => {
    render(<UfmPage />);
    fireEvent.click(screen.getByText('switch to upsert'));
    mocks.setMode.mock.calls[0]?.[1].onSuccess({
      status: 409,
      body: { error: 'the stack runs without the simulated UFM' },
    });
    expect(mocks.toastError).toHaveBeenCalledWith('the stack runs without the simulated UFM');
    expect(mocks.refetch).toHaveBeenCalled();
  });
});
