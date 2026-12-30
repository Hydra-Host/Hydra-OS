// GET routes the inventory does not expect to answer 403 to a key scoped to an unrelated permission, with the statuses each accepts.
// A gate added to an entry that does not accept 403 must update that entry in the same merge request.
export interface RouteBaselineEntry {
  method: 'GET';
  path: string;
  reason: string;
  statuses: readonly number[];
}

// Valid input for routes that validate their query before they check access, so the sweep reaches the access check.
export const PROBE_QUERIES: Readonly<Record<string, string>> = {
  '/api/v1/dcim/rack-assignments': '?rackId=00000000-0000-4000-8000-000000000000',
  '/api/v1/ipam/prefix-tree': '?vrfId=00000000-0000-4000-8000-000000000000',
  '/api/v1/tags/filter-options': '?objectType=INTERFACE',
};

export function baselineKey(entry: Pick<RouteBaselineEntry, 'method' | 'path'>): string {
  return `${entry.method} ${entry.path}`;
}

const SELF_SERVICE = 'self-service read of the caller own data';
const GLOBAL_CATALOG = 'global catalog shared by every organization';
const SESSION_ONLY = 'session-only route, an API key is rejected with 401';
const SSH_KEYS = 'the ssh key routes answer for the ssh-key:read scope of the probe key';
const TRACKED_ELSEWHERE = 'tracked separately from this inventory';

const OK = [200] as const;
const UNAUTHENTICATED = [401] as const;
const BAD_REQUEST = [400] as const;
const OK_OR_FORBIDDEN = [200, 403] as const;
// 404 covers a plugin that the e2e config or the public tree leaves out
const OK_FORBIDDEN_OR_ABSENT = [200, 403, 404] as const;

export const GET_ROUTE_BASELINE: readonly RouteBaselineEntry[] = [
  { method: 'GET', path: '/api/events/notifications', reason: `${SELF_SERVICE} (notification stream)`, statuses: OK },
  { method: 'GET', path: '/api/v1/me', reason: SELF_SERVICE, statuses: OK },
  {
    method: 'GET',
    path: '/api/v1/plugins/host-context',
    reason: `${SELF_SERVICE} (audience flags of the caller)`,
    statuses: OK,
  },
  { method: 'GET', path: '/api/v1/organizations', reason: SESSION_ONLY, statuses: UNAUTHENTICATED },
  { method: 'GET', path: '/api/v1/organizations/allowed-types', reason: SESSION_ONLY, statuses: UNAUTHENTICATED },
  { method: 'GET', path: '/api/v1/users/invitations', reason: SESSION_ONLY, statuses: UNAUTHENTICATED },

  {
    method: 'GET',
    path: '/api/v1/organizations/permissions',
    reason: `${GLOBAL_CATALOG} (permission catalog)`,
    statuses: OK,
  },
  { method: 'GET', path: '/api/v1/circuits/providers', reason: `${GLOBAL_CATALOG} (circuit providers)`, statuses: OK },
  {
    method: 'GET',
    path: '/api/v1/circuits/provider-networks',
    reason: `${GLOBAL_CATALOG} (provider networks)`,
    statuses: OK,
  },
  { method: 'GET', path: '/api/v1/inventory/regions', reason: `${GLOBAL_CATALOG} (regions)`, statuses: OK },
  {
    method: 'GET',
    path: '/api/v1/geocoding/status',
    reason: 'address lookup availability, no tenant data',
    statuses: OK,
  },
  {
    method: 'GET',
    path: '/api/v1/geocoding/suggestions',
    reason: 'address lookup without tenant data; 400 without a query',
    statuses: BAD_REQUEST,
  },
  {
    method: 'GET',
    path: '/api/v1/geocoding/resolve',
    reason: 'address lookup without tenant data; 400 without a query',
    statuses: BAD_REQUEST,
  },

  { method: 'GET', path: '/api/v1/sshkeys', reason: SSH_KEYS, statuses: OK },
  { method: 'GET', path: '/api/v1/sshkeys/organization', reason: SSH_KEYS, statuses: OK },

  { method: 'GET', path: '/api/v1/facilities', reason: TRACKED_ELSEWHERE, statuses: OK_OR_FORBIDDEN },
  { method: 'GET', path: '/api/v1/organizations/roles', reason: TRACKED_ELSEWHERE, statuses: OK_OR_FORBIDDEN },

  {
    method: 'GET',
    path: '/api/v1/plugins/device-monitoring/devices',
    reason: TRACKED_ELSEWHERE,
    statuses: OK_FORBIDDEN_OR_ABSENT,
  },
  {
    method: 'GET',
    path: '/api/v1/plugins/device-monitoring/devices/paged',
    reason: TRACKED_ELSEWHERE,
    statuses: OK_FORBIDDEN_OR_ABSENT,
  },
  {
    method: 'GET',
    path: '/api/v1/plugins/lender-device-associations/associations',
    reason: TRACKED_ELSEWHERE,
    statuses: OK_FORBIDDEN_OR_ABSENT,
  },
  {
    method: 'GET',
    path: '/api/v1/plugins/lender-device-associations/dashboard-summary',
    reason: TRACKED_ELSEWHERE,
    statuses: OK_FORBIDDEN_OR_ABSENT,
  },
  {
    method: 'GET',
    path: '/api/v1/plugins/lender-device-associations/legacy/associations',
    reason: TRACKED_ELSEWHERE,
    statuses: OK_FORBIDDEN_OR_ABSENT,
  },
  {
    method: 'GET',
    path: '/api/v1/plugins/lender-device-associations/legacy/test-runs',
    reason: TRACKED_ELSEWHERE,
    statuses: OK_FORBIDDEN_OR_ABSENT,
  },
];
