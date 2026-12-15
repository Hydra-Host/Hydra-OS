// Pins the DHCP standby health projection shared by the presence hash and /api/status: field mapping and error sanitising.
import { describe, expect, it } from 'vitest';

import type { DhcpStandbyHealth } from '../../dhcp/dhcp-manager.service';
import { projectDhcpStandbyHealth, sanitizeStatusError } from '../dhcp-standby-health.projection';

const populated: DhcpStandbyHealth = {
  isLeader: true,
  hydrated: true,
  answering: true,
  pxePortBound: true,
  claimFailureCount: 3,
  lastClaimError: 'connect ECONNREFUSED',
  hydrateStalledSince: 1_700_000_000_000,
  primaryInterface: { name: 'eth0', ip: '10.0.0.2' },
};

describe('projectDhcpStandbyHealth', () => {
  it('maps every field of a populated standby health to the snake_case payload', () => {
    expect(projectDhcpStandbyHealth(populated)).toStrictEqual({
      is_leader: true,
      hydrated: true,
      answering: true,
      pxe_port_bound: true,
      claim_failure_count: 3,
      last_claim_error: 'connect ECONNREFUSED',
      hydrate_stalled_since: 1_700_000_000_000,
    });
  });

  it('keeps nulls and false values of an idle standby', () => {
    expect(
      projectDhcpStandbyHealth({
        isLeader: false,
        hydrated: false,
        answering: false,
        pxePortBound: false,
        claimFailureCount: 0,
        lastClaimError: null,
        hydrateStalledSince: null,
        primaryInterface: null,
      }),
    ).toStrictEqual({
      is_leader: false,
      hydrated: false,
      answering: false,
      pxe_port_bound: false,
      claim_failure_count: 0,
      last_claim_error: null,
      hydrate_stalled_since: null,
    });
  });

  it('maps each boolean to its own field', () => {
    expect(
      projectDhcpStandbyHealth({ ...populated, isLeader: true, hydrated: false, answering: true, pxePortBound: false }),
    ).toMatchObject({ is_leader: true, hydrated: false, answering: true, pxe_port_bound: false });
    expect(
      projectDhcpStandbyHealth({ ...populated, isLeader: false, hydrated: true, answering: false, pxePortBound: true }),
    ).toMatchObject({ is_leader: false, hydrated: true, answering: false, pxe_port_bound: true });
  });

  it('sanitises the last claim error', () => {
    const payload = projectDhcpStandbyHealth({ ...populated, lastClaimError: `  redis\n\tdown ${'x'.repeat(200)}  ` });
    expect(payload.last_claim_error).toBe(`redis down ${'x'.repeat(109)}…`);
  });
});

describe('sanitizeStatusError', () => {
  it('returns null for null', () => {
    expect(sanitizeStatusError(null)).toBeNull();
  });

  it('returns an empty string for empty or whitespace-only input', () => {
    expect(sanitizeStatusError('')).toBe('');
    expect(sanitizeStatusError(' \n\t ')).toBe('');
  });

  it('collapses whitespace runs to one space and trims', () => {
    expect(sanitizeStatusError('  connect\n\n  ECONNREFUSED\t10.0.0.1:6379  ')).toBe(
      'connect ECONNREFUSED 10.0.0.1:6379',
    );
  });

  it('keeps a message of exactly 120 characters', () => {
    const exact = 'a'.repeat(120);
    expect(sanitizeStatusError(exact)).toBe(exact);
  });

  it('truncates past 120 characters with an ellipsis', () => {
    expect(sanitizeStatusError('b'.repeat(121))).toBe(`${'b'.repeat(120)}…`);
  });

  it('measures the cap after collapsing whitespace', () => {
    const raw = `${'c'.repeat(60)}\n\n\n${'d'.repeat(59)}`;
    expect(sanitizeStatusError(raw)).toBe(`${'c'.repeat(60)} ${'d'.repeat(59)}`);
  });
});
