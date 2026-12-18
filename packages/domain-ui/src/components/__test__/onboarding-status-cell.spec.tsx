import { BOOT_CODES } from '@repo/utils';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { OnboardingState } from '../../hooks/onboarding-attempt';
import { OnboardingStatusCell, rowStatus, type OnboardingRowState } from '../onboarding-status-cell';

const NOW = Date.parse('2026-09-22T14:10:00.000Z');
const DEADLINE = NOW + 161_000;

const enrich = (attempt: OnboardingState): OnboardingRowState => ({ kind: 'enrich', attempt });

const failing: OnboardingRowState[] = [
  enrich({ kind: 'failed', code: 'PXE-110', message: 'The zone controller heard the machine and refused it.' }),
  enrich({ kind: 'failed', code: null, message: 'Wait for a DHCP request: no DHCP request in 180 s' }),
  enrich({ kind: 'gaveUp', message: 'iPXE gave up' }),
  { kind: 'commissionFailed', code: 'PXE-117', operation: 'Wait for Hydra OS Live', error: null },
  { kind: 'commissionFailed', code: null, operation: 'Wait for Hydra OS Live', error: 'no phone-home in 30 minutes' },
  { kind: 'commissionFailed', code: null, operation: null, error: null },
];

afterEach(cleanup);

describe('rowStatus', () => {
  it('never lets Failed stand alone', () => {
    for (const state of failing) {
      const row = rowStatus(state, NOW);
      expect(row.label).toBe('Failed');
      expect(row.line.length).toBeGreaterThan(0);
      expect(row.line).toMatch(/PXE-\d+|Wait for|Commission/);
    }
  });

  it('reads the code and the registry title, never a remedy the frontend wrote', () => {
    expect(rowStatus(enrich({ kind: 'failed', code: 'PXE-110', message: 'ignored' }), NOW).line).toBe(
      `PXE-110 ${BOOT_CODES['PXE-110'].title}`,
    );
    expect(rowStatus(enrich({ kind: 'gaveUp', message: 'ignored' }), NOW).line).toBe(
      `PXE-116 ${BOOT_CODES['PXE-116'].title}`,
    );
    expect(
      rowStatus(enrich({ kind: 'succeeded', warning: { code: 'PXE-117', message: 'ignored' } }), NOW),
    ).toMatchObject({ label: 'Enriched', variant: 'warning', line: `PXE-117 ${BOOT_CODES['PXE-117'].title}` });
  });

  it('pulses only while something is still moving', () => {
    const active = [
      enrich({ kind: 'starting' }),
      enrich({ kind: 'waiting', startedAt: NOW, deadlineAt: DEADLINE, step: 'wait_for_dhcp_offer', operation: null }),
      {
        kind: 'commissioning',
        phase: 'RUNNING',
        operation: null,
        deadlineAtMs: null,
        budgetMs: null,
        doneSteps: 3,
        totalSteps: 12,
      } satisfies OnboardingRowState,
    ];
    const still: OnboardingRowState[] = [
      { kind: 'detected', scannedAt: new Date(NOW - 120_000).toISOString() },
      { kind: 'enriched', discoveredAt: new Date(NOW - 3_600_000).toISOString() },
      { kind: 'ready', validatedAt: new Date(NOW).toISOString() },
      { kind: 'stalled', operation: 'Wait for Hydra OS Live' },
      { kind: 'noServer' },
      { kind: 'done' },
      enrich({ kind: 'unknown', message: 'Status unreadable for 3 polls', stillRunning: true }),
      ...failing,
    ];
    for (const state of active) expect(rowStatus(state, NOW).active).toBe(true);
    for (const state of still) expect(rowStatus(state, NOW).active).toBe(false);
  });

  it('writes the vocabulary lines', () => {
    expect(rowStatus({ kind: 'detected', scannedAt: new Date(NOW - 120_000).toISOString() }, NOW)).toMatchObject({
      label: 'Detected',
      variant: 'secondary',
      line: 'Scanned 2 min ago',
    });
    expect(rowStatus({ kind: 'enriched', discoveredAt: new Date(NOW - 3_600_000).toISOString() }, NOW).line).toBe(
      'Discovery facts 1 h ago',
    );
    expect(rowStatus({ kind: 'ready', validatedAt: new Date(NOW).toISOString() }, NOW).line).toBe('Validated just now');
    expect(rowStatus(enrich({ kind: 'starting' }), NOW).line).toBe(
      'Power cycling into the discovery OS',
    );
    expect(rowStatus({ kind: 'stalled', operation: 'Wait for Hydra OS Live' }, NOW).line).toBe(
      'Past the Wait for Hydra OS Live deadline with no step activity',
    );
    expect(rowStatus({ kind: 'noServer' }, NOW)).toMatchObject({
      label: 'Unknown',
      line: 'Job finished but no server record exists',
    });
    expect(rowStatus({ kind: 'done' }, NOW)).toMatchObject({
      label: 'Done',
      line: 'Acknowledge to move it to inventory',
    });
    expect(
      rowStatus(
        {
          kind: 'commissioning',
          phase: 'RUNNING',
          operation: null,
          deadlineAtMs: null,
          budgetMs: null,
          doneSteps: 3,
          totalSteps: 12,
        },
        NOW,
      ).line,
    ).toBe('RUNNING · 3 of 12 steps');
  });
});

describe('OnboardingStatusCell', () => {
  it('counts down from the deadline the waiting step published', () => {
    const { container } = render(
      <OnboardingStatusCell
        state={enrich({
          kind: 'waiting',
          startedAt: NOW,
          deadlineAt: DEADLINE,
          step: 'wait_for_dhcp_offer',
          operation: 'Wait for a DHCP request',
        })}
        now={NOW}
      />,
    );
    expect(screen.getByText('Waiting')).toBeInTheDocument();
    expect(screen.getByText(/Wait for a DHCP request ·/)).toBeInTheDocument();
    expect(container.querySelector('time')?.getAttribute('datetime')).toBe(new Date(DEADLINE).toISOString());
    expect(container.querySelector('time')?.textContent).toMatch(/left$/);
  });

  it('falls back to the raw step name when the wait step has no label', () => {
    render(
      <OnboardingStatusCell
        state={enrich({
          kind: 'waiting',
          startedAt: NOW,
          deadlineAt: DEADLINE,
          step: 'wait_for_dhcp_offer',
          operation: null,
        })}
      />,
    );
    expect(screen.getByText(/wait_for_dhcp_offer ·/)).toBeInTheDocument();
  });

  it('states the commission wait against its budget', () => {
    const { container } = render(
      <OnboardingStatusCell
        state={{
          kind: 'commissioning',
          phase: 'RUNNING',
          operation: 'Wait for Hydra OS Live',
          deadlineAtMs: DEADLINE,
          budgetMs: 1_800_000,
          doneSteps: 8,
          totalSteps: 12,
        }}
      />,
    );
    expect(screen.getByText('Commissioning')).toBeInTheDocument();
    expect(screen.getByText(/Wait for Hydra OS Live ·/)).toHaveTextContent(/left of 30m 0s$/);
    expect(container.querySelector('time')?.getAttribute('datetime')).toBe(new Date(DEADLINE).toISOString());
  });

  it('renders Failed only beside a code or a step name', () => {
    for (const state of failing) {
      const { unmount } = render(<OnboardingStatusCell state={state} now={NOW} />);
      const badge = screen.getByText('Failed');
      const line = badge.nextElementSibling?.textContent ?? '';
      expect(line).toMatch(/PXE-\d+|Wait for|Commission/);
      unmount();
    }
  });

  it('is the row expander when it can toggle, and plain text when it cannot', () => {
    const onToggle = vi.fn();
    const { rerender } = render(<OnboardingStatusCell state={{ kind: 'done' }} expanded={false} onToggle={onToggle} />);
    const button = screen.getByRole('button', { name: /Done/ });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(<OnboardingStatusCell state={{ kind: 'done' }} expanded onToggle={onToggle} />);
    expect(screen.getByRole('button', { name: /Done/ })).toHaveAttribute('aria-expanded', 'true');

    rerender(<OnboardingStatusCell state={{ kind: 'done' }} />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
  });

  it('labels a stopped attempt as stopped', () => {
    const stopped = enrich({ kind: 'stopped', message: 'Cancelled by operator' });
    expect(rowStatus(stopped, NOW)).toMatchObject({
      label: 'Stopped',
      variant: 'outline',
      active: false,
      line: 'Cancelled by operator',
    });
    render(<OnboardingStatusCell state={stopped} now={NOW} />);
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.getByText('Cancelled by operator')).toBeInTheDocument();
    expect(screen.queryByText('Failed')).not.toBeInTheDocument();
  });

  it('adds the attempt ordinal after a cancelled attempt', () => {
    render(<OnboardingStatusCell state={enrich({ kind: 'starting' })} attempt={2} />);
    expect(screen.getByText(/Power cycling into the discovery OS · attempt 2$/)).toBeInTheDocument();
  });

  it('pulses only when motion is allowed and the state is active', () => {
    const { rerender } = render(<OnboardingStatusCell state={enrich({ kind: 'starting' })} />);
    expect(screen.getByText('Starting').className).toContain('motion-safe:animate-pulse');
    rerender(<OnboardingStatusCell state={{ kind: 'done' }} />);
    expect(screen.getByText('Done').className).not.toContain('animate-pulse');
  });
});
