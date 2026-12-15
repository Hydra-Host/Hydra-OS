import type { LifecycleJobEvent, LifecycleJobSummary } from '@repo/api-client';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OPEN_JOB_POLL_MS } from '../../hooks/poll-intervals';
import type { DiagnosticsApi } from '../../hooks/use-diagnostics-api';
import { fakeDiagnosticsApi, pageOf, renderWithDiagnostics } from '../../test/diagnostics-harness';

vi.mock('@repo/ui/components/select', () => ({
  Select: (props: { value?: string; onValueChange?: (value: string) => void; children?: ReactNode }) => (
    <select value={props.value} onChange={(event) => props.onValueChange?.(event.target.value)}>
      {props.children}
    </select>
  ),
  SelectContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children?: ReactNode }) => (
    <option value={value}>{children}</option>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
}));

import { JOB_EVENTS_UNAVAILABLE_MESSAGE, NO_JOB_EVENTS_ACCESS_MESSAGE } from '../job-steps-pane';
import { LifecycleProgressCard, type LifecycleProgressCardProps } from '../lifecycle-progress-card';
import { NODE_NOT_BACK_NOTE, WAITING_FOR_NODE_NOTE } from '../saga-step-focus';

const NEWER_ID = '22222222-2222-4222-8222-222222222222';
const OLDER_ID = '11111111-1111-4111-8111-111111111111';
const ZONE_ID = '44444444-4444-4444-8444-444444444444';

const listJobs = vi.fn<DiagnosticsApi['listJobs']>();
const jobEvents = vi.fn<DiagnosticsApi['jobEvents']>();

function summary(id: string, over: Partial<LifecycleJobSummary> = {}): LifecycleJobSummary {
  return {
    id,
    jobType: 'Enrichment',
    phase: 'COMPLETED',
    deviceId: null,
    deploymentId: null,
    source: 'manual',
    performedBy: null,
    error: null,
    createdAt: '2026-09-18T15:25:28.000Z',
    completedAt: '2026-09-18T15:31:02.000Z',
    ...over,
  };
}

function event(stepName: string): LifecycleJobEvent {
  return {
    id: `e-${stepName}`,
    sagaName: 'enrich_via_pxe',
    stepName,
    operation: null,
    eventType: 'step_completed',
    status: 'complete',
    result: null,
    error: null,
    attempt: 0,
    occurredAt: '2026-09-18T15:25:31.000Z',
    deadlineAtMs: null,
    warning: null,
    recordedAt: '2026-09-18T15:25:31.000Z',
    origin: 'bridge',
  };
}

const events = { data: [event('power_off')], meta: { truncated: false, cap: 500 } };

function renderCard(props: Partial<LifecycleProgressCardProps> = {}, overrides: Partial<DiagnosticsApi> = {}) {
  return renderWithDiagnostics(
    <LifecycleProgressCard scope={{ zoneId: ZONE_ID }} title="Enrich attempts" {...props} />,
    fakeDiagnosticsApi({ listJobs, jobEvents, ...overrides }),
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  listJobs.mockReset();
  jobEvents.mockReset();
});

describe('LifecycleProgressCard', () => {
  it('lists the scope it was given and opens the newest job without any log pane', async () => {
    listJobs.mockResolvedValue(pageOf([summary(NEWER_ID), summary(OLDER_ID)]));
    jobEvents.mockResolvedValue(events);
    renderCard({ description: 'Steps the zone controller ran for this attempt.' });

    expect(await screen.findByText('power_off')).toBeInTheDocument();
    expect(screen.getByText('Enrich attempts')).toBeInTheDocument();
    expect(screen.getByText('Steps the zone controller ran for this attempt.')).toBeInTheDocument();
    expect(listJobs).toHaveBeenCalledWith({ zoneId: ZONE_ID }, { page: 1, pageSize: 20 });
    expect(jobEvents).toHaveBeenCalledWith(NEWER_ID);
    expect(screen.getByRole('combobox')).toHaveValue(NEWER_ID);
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('opens the job it was asked for instead of the newest', async () => {
    listJobs.mockResolvedValue(pageOf([summary(NEWER_ID), summary(OLDER_ID)]));
    jobEvents.mockResolvedValue(events);
    renderCard({ jobId: OLDER_ID });

    await screen.findByText('power_off');
    expect(jobEvents).toHaveBeenCalledWith(OLDER_ID);
    expect(jobEvents).not.toHaveBeenCalledWith(NEWER_ID);
    expect(screen.getByRole('combobox')).toHaveValue(OLDER_ID);
  });

  it('still opens a job the listed page does not hold', async () => {
    listJobs.mockResolvedValue(pageOf([summary(NEWER_ID)]));
    jobEvents.mockResolvedValue(events);
    renderCard({ jobId: OLDER_ID });

    await screen.findByText('power_off');
    expect(jobEvents).toHaveBeenCalledWith(OLDER_ID);
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('switches the detail to the chosen job', async () => {
    listJobs.mockResolvedValue(pageOf([summary(NEWER_ID), summary(OLDER_ID)]));
    jobEvents.mockResolvedValue(events);
    renderCard();
    await screen.findByText('power_off');

    fireEvent.change(screen.getByRole('combobox'), { target: { value: OLDER_ID } });

    await waitFor(() => expect(jobEvents).toHaveBeenCalledWith(OLDER_ID));
    expect(screen.getByRole('combobox')).toHaveValue(OLDER_ID);
  });

  it('says what the caller wants when no job has run yet', async () => {
    listJobs.mockResolvedValue(pageOf([]));
    renderCard({ emptyText: 'No enrichment has run for this device.' });

    expect(await screen.findByText('No enrichment has run for this device.')).toBeInTheDocument();
    expect(jobEvents).not.toHaveBeenCalled();
  });

  it('tells a forbidden viewer so and everyone else that the list failed', async () => {
    listJobs.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));
    renderCard();
    expect(await screen.findByText('You do not have access to job events.')).toBeInTheDocument();

    cleanup();
    listJobs.mockRejectedValue(new Error('boom'));
    renderCard();
    expect(await screen.findByText('The lifecycle jobs could not be loaded.')).toBeInTheDocument();
  });

  it('waits for the gates before listing any job', () => {
    renderCard({}, { gates: { isLoading: true, can: () => false } });

    expect(listJobs).not.toHaveBeenCalled();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('polls the list while a job is in flight and stops once every job has finished', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    listJobs.mockResolvedValue(pageOf([summary(NEWER_ID, { phase: 'RUNNING', completedAt: null })]));
    jobEvents.mockResolvedValue({ data: [], meta: { truncated: false, cap: 500 } });
    renderCard();
    await waitFor(() => expect(listJobs).toHaveBeenCalledTimes(1));

    listJobs.mockResolvedValue(pageOf([summary(NEWER_ID)]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OPEN_JOB_POLL_MS);
    });
    await waitFor(() => expect(listJobs).toHaveBeenCalledTimes(2));
    await act(async () => {});

    await act(async () => {
      await vi.advanceTimersByTimeAsync(OPEN_JOB_POLL_MS * 2);
    });
    expect(listJobs).toHaveBeenCalledTimes(2);
  });

  it('shows the job kind and its times when there is only one job', async () => {
    const createdAt = '2026-09-18T15:25:28.000Z';
    const completedAt = '2026-09-18T15:31:02.000Z';
    listJobs.mockResolvedValue(pageOf([summary(NEWER_ID, { jobType: 'Reprovision', createdAt, completedAt })]));
    jobEvents.mockResolvedValue(events);
    renderCard();

    expect(await screen.findByText('Reprovision')).toBeInTheDocument();
    expect(screen.getByText(`Requested ${new Date(createdAt).toLocaleString()}`)).toBeInTheDocument();
    expect(screen.getByText(`Finished ${new Date(completedAt).toLocaleString()}`)).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('says the node has not come back while the job is awaiting phone-home', async () => {
    listJobs.mockResolvedValue(
      pageOf([summary(NEWER_ID, { jobType: 'Reprovision', phase: 'AWAITING_PHONE_HOME', completedAt: null })]),
    );
    jobEvents.mockResolvedValue(events);
    renderCard();

    await screen.findByText('Reprovision');
    expect(await screen.findByText(WAITING_FOR_NODE_NOTE)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/Finished /);
    expect(screen.queryByText(/^Finished /)).not.toBeInTheDocument();
  });

  it.each([
    {
      name: 'job events are forbidden',
      reject: Object.assign(new Error('forbidden'), { status: 403 }),
      message: NO_JOB_EVENTS_ACCESS_MESSAGE,
    },
    { name: 'job events fail to load', reject: new Error('boom'), message: JOB_EVENTS_UNAVAILABLE_MESSAGE },
  ])(
    'still says the node has not come back, without claiming the steps finished, when $name',
    async ({ reject, message }) => {
      listJobs.mockResolvedValue(
        pageOf([summary(NEWER_ID, { jobType: 'Reprovision', phase: 'AWAITING_PHONE_HOME', completedAt: null })]),
      );
      jobEvents.mockRejectedValue(reject);
      renderCard();

      const note = await screen.findByText(NODE_NOT_BACK_NOTE);
      const pane = await screen.findByText(message);
      expect(note.compareDocumentPosition(pane) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(document.body).not.toHaveTextContent(WAITING_FOR_NODE_NOTE);
    },
  );

  it('does not claim the steps finished next to an empty step timeline', async () => {
    listJobs.mockResolvedValue(
      pageOf([summary(NEWER_ID, { jobType: 'Reprovision', phase: 'AWAITING_PHONE_HOME', completedAt: null })]),
    );
    jobEvents.mockResolvedValue({ data: [], meta: { truncated: false, cap: 500 } });
    renderCard();

    expect(await screen.findByText(NODE_NOT_BACK_NOTE)).toBeInTheDocument();
    expect(await screen.findByText(/No step events were recorded/)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(WAITING_FOR_NODE_NOTE);
  });

  it('renders the renter view with the focus block and without results', async () => {
    listJobs.mockResolvedValue(pageOf([summary(NEWER_ID)]));
    jobEvents.mockResolvedValue({
      data: [{ ...event('power_off'), result: { bmc_ip: '10.40.0.17' } }],
      meta: { truncated: false, cap: 500 },
    });
    renderCard({ redact: true });

    expect(await screen.findByText('All steps finished')).toBeInTheDocument();
    expect(screen.queryByText('10.40.0.17')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Raw result' })).not.toBeInTheDocument();
  });
});
