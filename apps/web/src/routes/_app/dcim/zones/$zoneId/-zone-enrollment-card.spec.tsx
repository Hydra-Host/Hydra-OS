// @vitest-environment jsdom
// The enrollment card on the zone Access tab against a stubbed client: loading, not enrolled, enrolled and the error states.
import { formatShortDateTime } from '@repo/utils';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type QueryResult = { data?: { status: number; body: unknown }; error?: unknown; isPending?: boolean };

const state = vi.hoisted(() => ({ result: {} as QueryResult, args: [] as unknown[] }));

vi.mock('~/lib/api', () => ({
  tsr: {
    getZoneEnrollment: {
      useQuery: (args: unknown) => {
        state.args.push(args);
        return { isPending: false, error: null, ...state.result };
      },
    },
  },
}));

import { ZoneEnrollmentCard } from './-zone-enrollment-card';

const ZONE_ID = '11111111-1111-4111-8111-111111111111';
const FINGERPRINT = 'ab'.repeat(32);

afterEach(() => {
  cleanup();
  state.result = {};
  state.args.length = 0;
});

describe('ZoneEnrollmentCard', () => {
  it('reads the enrollment of its zone', () => {
    state.result = { data: { status: 200, body: { enrollment: null } } };
    render(<ZoneEnrollmentCard zoneId={ZONE_ID} />);

    expect(state.args.at(-1)).toMatchObject({ queryData: { params: { zoneId: ZONE_ID } } });
  });

  it('shows the fingerprint, the generation and the enrollment time of an enrolled zone', () => {
    state.result = {
      data: {
        status: 200,
        body: {
          enrollment: { zonePubFingerprint: FINGERPRINT, generation: 3, enrolledAt: '2026-12-01T10:00:00.000Z' },
        },
      },
    };
    render(<ZoneEnrollmentCard zoneId={ZONE_ID} />);

    expect(screen.getByText('Key fingerprint')).toBeTruthy();
    expect(screen.getByText(FINGERPRINT)).toBeTruthy();
    expect(screen.getByText('Generation').nextElementSibling?.textContent).toBe('3');
    expect(screen.getByText('Enrolled').nextElementSibling?.textContent).toBe(
      formatShortDateTime('2026-12-01T10:00:00.000Z'),
    );
    expect(screen.queryByText('Not enrolled')).toBeNull();
  });

  it('says so when no zone controller has enrolled the zone', () => {
    state.result = { data: { status: 200, body: { enrollment: null } } };
    render(<ZoneEnrollmentCard zoneId={ZONE_ID} />);

    expect(screen.getByText('Not enrolled')).toBeTruthy();
  });

  it('shows a loading placeholder while the read is pending', () => {
    state.result = { isPending: true };
    render(<ZoneEnrollmentCard zoneId={ZONE_ID} />);

    expect(screen.queryByText('Not enrolled')).toBeNull();
    expect(screen.queryByText('Key fingerprint')).toBeNull();
  });

  it('shows a permission message on 403', () => {
    state.result = { error: { status: 403, body: { message: 'Forbidden' } } };
    render(<ZoneEnrollmentCard zoneId={ZONE_ID} />);

    expect(screen.getByText('You do not have permission to view enrollment.')).toBeTruthy();
  });

  it('shows the server message on another failure', () => {
    state.result = { error: { status: 500, body: { message: 'Database unavailable' } } };
    render(<ZoneEnrollmentCard zoneId={ZONE_ID} />);

    expect(screen.getByText('Database unavailable')).toBeTruthy();
  });
});
