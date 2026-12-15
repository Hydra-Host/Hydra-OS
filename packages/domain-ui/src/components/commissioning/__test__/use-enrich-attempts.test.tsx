import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { LifecycleJobEvent, LifecycleJobSummary } from '@repo/api-client';
import { DiagnosticsApiProvider, type DiagnosticsApi } from '../../../hooks/use-diagnostics-api';

import { useEnrichAttempts } from '../use-enrich-attempts';

const ZONE = 'zone-1';
const ATTEMPTS_KEY = `commissioning:attempts:${ZONE}`;
const unused = () => Promise.reject(new Error('unused'));

function job(overrides: Partial<LifecycleJobSummary> = {}): LifecycleJobSummary {
  return {
    id: 'job-listed',
    jobType: 'Enrichment',
    phase: 'RUNNING',
    deviceId: null,
    deploymentId: null,
    source: 'UI',
    performedBy: null,
    error: null,
    createdAt: '2026-09-22T14:00:00.000Z',
    completedAt: null,
    ...overrides,
  };
}

function event(overrides: Partial<LifecycleJobEvent> = {}): LifecycleJobEvent {
  return {
    id: 'evt-1',
    sagaName: 'discovery',
    stepName: 'wait_for_dhcp_offer',
    operation: 'Wait for a DHCP request',
    eventType: 'stage_changed',
    status: 'running',
    result: null,
    error: null,
    attempt: 0,
    deadlineAtMs: null,
    warning: null,
    occurredAt: '2026-09-22T14:01:00.000Z',
    recordedAt: '2026-09-22T14:01:00.000Z',
    origin: 'bridge',
    ...overrides,
  };
}

const sagaComplete = event({
  id: 'evt-2',
  stepName: '(saga)',
  operation: null,
  eventType: 'job_completed',
  status: 'complete',
  occurredAt: '2026-09-22T14:05:00.000Z',
  recordedAt: '2026-09-22T14:05:00.000Z',
});

function setup(listed: LifecycleJobSummary[], eventsByJob: Record<string, LifecycleJobEvent[]> = {}) {
  const listJobs = vi.fn(async () => ({
    data: listed,
    meta: { page: 1, pageSize: 20, totalItems: listed.length, totalPages: 1 },
  }));
  const jobEvents = vi.fn(async (jobId: string) => ({
    data: eventsByJob[jobId] ?? [],
    meta: { truncated: false, cap: 500 },
  }));
  const api: DiagnosticsApi = {
    bootTrail: unused,
    bootReadiness: unused,
    healthSummary: unused,
    listHealthChecks: unused,
    requestHealthCheck: unused,
    listDeviceTokens: unused,
    listJobs,
    jobEvents,
    jobLogsPage: unused,
    solLogsPage: unused,
    gates: { isLoading: false, can: () => true },
    hrefs: {
      jobs: (deviceId) => `/servers/${deviceId}/jobs`,
      diagnostics: (deviceId) => `/servers/${deviceId}/diagnostics`,
      health: (deviceId) => `/servers/${deviceId}/health`,
      prefix: () => null,
      zone: () => null,
      server: () => '',
      zoneCommission: () => null,
    },
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <DiagnosticsApiProvider api={api}>{children}</DiagnosticsApiProvider>
    </QueryClientProvider>
  );
  return { ...renderHook(() => useEnrichAttempts(ZONE), { wrapper }), listJobs, jobEvents, queryClient };
}

beforeEach(() => {
  window.sessionStorage.clear();
});

describe('useEnrichAttempts', () => {
  it('keeps a stored row mapping whose job the listed page does not hold', async () => {
    window.sessionStorage.setItem(ATTEMPTS_KEY, JSON.stringify({ 'row-a': 'job-off-page' }));
    const { result, listJobs, queryClient } = setup([job()]);

    await waitFor(() => expect(listJobs).toHaveBeenCalled());
    await act(async () => {
      await queryClient.refetchQueries();
    });

    expect(result.current.attemptFor('row-a')).toEqual({ jobId: 'job-off-page', job: null, events: [] });
    expect(result.current.anyOpen).toBe(true);
    expect(JSON.parse(window.sessionStorage.getItem(ATTEMPTS_KEY) ?? '{}')).toEqual({ 'row-a': 'job-off-page' });
  });

  it('stops polling an unlisted job once its events carry the saga outcome, and keeps the row mapped', async () => {
    const { result } = setup([], { 'job-done': [event(), sagaComplete] });

    act(() => result.current.start('row-a', 'job-done'));

    await waitFor(() => expect(result.current.anyOpen).toBe(false));
    expect(result.current.attemptFor('row-a')).toMatchObject({ jobId: 'job-done', job: null });
    expect(result.current.attemptFor('row-a')?.events).toHaveLength(2);
  });

  it('stops polling a listed job once it settled', async () => {
    const settled = job({ id: 'job-listed', phase: 'COMPLETED', completedAt: '2026-09-22T14:05:00.000Z' });
    const { result } = setup([settled], { 'job-listed': [event()] });

    act(() => result.current.start('row-a', 'job-listed'));

    await waitFor(() => expect(result.current.anyOpen).toBe(false));
    expect(result.current.attemptFor('row-a')?.job).toEqual(settled);
  });

  it('polls while a listed job runs even when its events already ended a saga', async () => {
    const { result } = setup([job({ id: 'job-listed' })], { 'job-listed': [sagaComplete] });

    act(() => result.current.start('row-a', 'job-listed'));

    await waitFor(() => expect(result.current.attemptFor('row-a')?.job).not.toBeNull());
    expect(result.current.anyOpen).toBe(true);
  });

  it('replaces the mapping when a new enrich starts for the same row', () => {
    const { result } = setup([]);

    act(() => result.current.start('row-a', 'job-first'));
    act(() => result.current.start('row-a', 'job-second'));

    expect(result.current.attemptFor('row-a')?.jobId).toBe('job-second');
    expect(result.current.byJobId.has('job-first')).toBe(false);
    expect(JSON.parse(window.sessionStorage.getItem(ATTEMPTS_KEY) ?? '{}')).toEqual({ 'row-a': 'job-second' });
  });
});
