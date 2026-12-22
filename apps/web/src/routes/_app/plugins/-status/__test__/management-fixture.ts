import type {
  PluginLayerPending,
  PluginManagementState,
  PluginRevision,
  PluginSettingsDocument,
} from '@repo/api-client';
import { vi } from 'vitest';

export const MANAGEMENT: PluginManagementState = {
  management: 'config',
  appliedRevision: 12,
  bootedRevision: 12,
  recovery: null,
  snapshotStepSeen: true,
  restartRequired: false,
  pending: null,
  pendingVersion: 3,
  layer: { plugins: [], bind: {}, prefer: {}, grants: {} },
  locks: [],
  processes: [{ hostname: 'hub-1', revision: 12, lastSeenAt: '2026-12-10T14:05:00.000Z' }],
  canWriteConfig: true,
  canWriteGrants: true,
};

export const PENDING: PluginLayerPending = {
  version: 4,
  baseRevision: 12,
  edits: [
    { kind: 'setting', package: '@acme/geocoder-a', key: 'apiUrl', value: 'https://geo.example' },
    { kind: 'enabled', package: '@acme/geocoder-b', value: true },
  ],
  changes: [
    {
      area: 'setting',
      subject: '@acme/geocoder-a',
      key: 'apiUrl',
      before: 'https://old.example',
      after: 'https://geo.example',
    },
    { area: 'enabled', subject: '@acme/geocoder-b', after: true },
  ],
  authors: ['hydraos@hydraos.local'],
};

export const REVISIONS: PluginRevision[] = [
  { number: 12, authorEmail: 'hydraos@hydraos.local', appliedAt: '2026-12-10T14:02:00.000Z', changes: PENDING.changes },
  {
    number: 11,
    authorEmail: null,
    appliedAt: '2026-12-08T09:40:00.000Z',
    changes: [{ area: 'enabled', subject: '@acme/geocoder-b', after: true }],
  },
];

interface QueryStub {
  data?: { status: number; body: unknown };
  dataUpdatedAt?: number;
  isError: boolean;
  isPending: boolean;
}

interface ManagementQueryOptions {
  queryKey: readonly string[];
  refetchInterval?: (query: { state: { data?: QueryStub['data'] } }) => number | false;
}

function answer(body: unknown): QueryStub {
  return { data: { status: 200, body }, isError: false, isPending: false };
}

const NO_SETTINGS: QueryStub = { isError: true, isPending: false };

export const api = {
  management: answer(MANAGEMENT),
  revisions: answer({ revisions: REVISIONS }),
  settings: NO_SETTINGS,
  managementQueries: 0,
  managementOptions: undefined as ManagementQueryOptions | undefined,
  invalidate: vi.fn(),
  put: vi.fn(),
  putMany: vi.fn(),
  check: vi.fn(),
  apply: vi.fn(),
  discard: vi.fn(),
  rollback: vi.fn(),
};

export function setManagement(state: PluginManagementState): void {
  api.management = answer(state);
}

export function setRevisions(revisions: PluginRevision[]): void {
  api.revisions = answer({ revisions });
}

export function setSettings(document: PluginSettingsDocument): void {
  api.settings = answer(document);
}

/** Makes the stub wait until the returned function runs. */
export function hold(stub: { mockReturnValue(value: unknown): unknown }, value?: unknown): () => void {
  let release = (): void => undefined;
  stub.mockReturnValue(
    new Promise((resolve) => {
      release = () => resolve(value);
    }),
  );
  return () => release();
}

export function resetApi(): void {
  setManagement(MANAGEMENT);
  setRevisions(REVISIONS);
  api.settings = NO_SETTINGS;
  api.managementQueries = 0;
  api.managementOptions = undefined;
  for (const stub of [api.invalidate, api.put, api.putMany, api.check, api.apply, api.discard, api.rollback])
    stub.mockReset();
}

const mutation = (mutateAsync: unknown) => ({ useMutation: () => ({ mutateAsync, isPending: false }) });

const queryClient = { invalidateQueries: api.invalidate };

export const tsrStub = {
  useQueryClient: () => queryClient,
  getPluginManagement: {
    useQuery: (options: ManagementQueryOptions) => {
      api.managementQueries += 1;
      api.managementOptions = options;
      return api.management;
    },
  },
  listPluginRevisions: { useQuery: () => api.revisions },
  getPluginSettings: { useQuery: () => api.settings },
  addPluginLayerEdit: mutation(api.put),
  addPluginLayerEdits: mutation(api.putMany),
  checkPluginLayerPending: mutation(api.check),
  applyPluginLayerPending: mutation(api.apply),
  discardPluginLayerPending: mutation(api.discard),
  rollbackPluginRevision: mutation(api.rollback),
};
