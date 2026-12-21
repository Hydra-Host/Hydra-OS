export const DEPLOYMENT_KEY_PREFIX = ['deployment'] as const;
export const deploymentQueryKey = (deploymentId: string) => ['deployment', deploymentId] as const;
export const DEPLOYMENT_PROJECTS_KEY = ['deployment-projects'] as const;
export const LIFECYCLE_JOBS_KEY = ['lifecycle-jobs'] as const;

const CIRCUIT_QUERY_KEYS = new Set([
  'circuits',
  'circuit',
  'circuit-terminations',
  'circuit-termination',
  'providers',
  'provider',
  'circuit-types',
  'circuit-type',
]);

/** Provider and circuit-type reads carry circuit counts, so a circuit mutation invalidates them with the circuits. */
export const isCircuitQuery = (query: { queryKey: readonly unknown[] }) =>
  typeof query.queryKey[0] === 'string' && CIRCUIT_QUERY_KEYS.has(query.queryKey[0]);

const SSH_KEY_QUERY_KEYS = new Set(['ssh-keys', 'ssh-key', 'organization-ssh-keys']);

/** The account list and every deploy form's key picker read SSH keys, so a key mutation drops them all. */
export const isSshKeyQuery = (query: { queryKey: readonly unknown[] }) =>
  typeof query.queryKey[0] === 'string' && SSH_KEY_QUERY_KEYS.has(query.queryKey[0]);
