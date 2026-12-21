import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { preloadRouteChunks } from '~/test/preload-route-chunks';

const { listMemberships, listInvitations } = vi.hoisted(() => ({ listMemberships: vi.fn(), listInvitations: vi.fn() }));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => (options: object) => ({ options }),
}));

vi.mock('@repo/auth/client', () => ({
  useSession: () => ({ data: { session: { activeOrganizationId: 'org-a' }, user: { id: 'owner-user' } } }),
}));

const OWNER_PERMISSIONS = vi.hoisted(() => ['member:read', 'member:change-role', 'member:remove', 'organization:read']);

vi.mock('~/hooks/use-permissions', () => {
  const permissions = new Set(OWNER_PERMISSIONS);
  return {
    usePermissions: () => ({
      permissions,
      can: (resource: string, action: string) => permissions.has(`${resource}:${action}`),
    }),
  };
});

function role(id: string, name: string, permissionKeys: string[], isOwnerCapable: boolean) {
  return {
    id,
    name,
    slug: name.toLowerCase(),
    isSystem: true,
    isOwnerCapable,
    rolePermissions: permissionKeys.map((key) => {
      const [resource, action] = key.split(':');
      return { id: `${id}-${key}`, permission: { resource, action } };
    }),
    _count: { members: 1, invitations: 0 },
    createdAt: new Date('2026-10-01T00:00:00Z'),
    updatedAt: new Date('2026-10-01T00:00:00Z'),
  };
}

const roles = [
  role('role-owner', 'Owner', OWNER_PERMISSIONS, true),
  role('role-member', 'Member', ['member:read', 'organization:read'], false),
];

function membership(
  id: string,
  email: string,
  assignedRoleId: string | null,
  roleName: string,
  roleLockedByIdp = false,
) {
  return {
    id,
    userId: `user-${id}`,
    organizationId: 'org-a',
    role: roleName,
    assignedRoleId,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    updatedAt: new Date('2026-10-01T00:00:00Z'),
    deletedAt: null,
    user: { id: `user-${id}`, email, name: `${id} name`, image: null },
    roleLockedByIdp,
  };
}

vi.mock('~/lib/api', () => {
  const mutation = { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) };
  return {
    tsr: {
      listOrganizationRoles: { useQuery: () => ({ data: { status: 200, body: roles }, isLoading: false }) },
      listPermissions: {
        useQuery: () => ({
          data: {
            status: 200,
            body: OWNER_PERMISSIONS.map((key) => {
              const [resource, action] = key.split(':');
              return { resource, action };
            }),
          },
          isLoading: false,
        }),
      },
      getOrganizationMemberships: { useQuery: listMemberships },
      listInvitations: {
        useQuery: listInvitations.mockReturnValue({
          data: { status: 200, body: { data: [], meta: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } } },
          isLoading: false,
        }),
      },
      assignRoleToMember: mutation,
      grantOwnerAccess: mutation,
      revokeOwnerAccess: mutation,
      transferOwnership: mutation,
    },
  };
});

import { Route } from './route';

window.scrollTo = vi.fn();
vi.stubGlobal(
  'matchMedia',
  vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
);

await preloadRouteChunks(Route);
const MembersPage = Route.options.component;
if (!MembersPage) throw new Error('members route has no component');
const rootRoute = createRootRoute({ component: () => <MembersPage /> });

async function renderMembersPage() {
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ['/'] }) });
  await router.load();
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

async function roleCell(email: string) {
  const row = (await screen.findByText(email)).closest('tr');
  if (!row) throw new Error(`no table row for ${email}`);
  return within(row);
}

describe('MembersPage role column', () => {
  beforeEach(() => {
    const members = [
      membership('m-owner', 'owner@example.test', 'role-owner', 'Owner'),
      membership('m-plain', 'plain@example.test', 'role-member', 'Member'),
      membership('m-managed', 'managed@example.test', null, 'Ops Engineer'),
      membership('m-locked', 'locked@example.test', 'role-member', 'Member', true),
    ];
    listMemberships.mockReturnValue({
      data: {
        status: 200,
        body: { data: members, meta: { page: 1, pageSize: 50, totalItems: members.length, totalPages: 1 } },
      },
      isLoading: false,
      isFetching: false,
    });
  });

  it('shows a private-catalog member as a read-only role badge', async () => {
    await renderMembersPage();

    const managed = await roleCell('managed@example.test');
    expect(managed.getByText('Ops Engineer')).toBeInTheDocument();
    expect(managed.queryByRole('combobox')).not.toBeInTheDocument();
    expect(managed.queryByText('No role assigned')).not.toBeInTheDocument();
  });

  it('keeps the role select for a member whose role the owner can see and outranks', async () => {
    await renderMembersPage();

    const plain = await roleCell('plain@example.test');
    expect(plain.getByRole('combobox')).toHaveTextContent('Member');
  });

  it('disables role editing up front for a member whose role is managed by the IdP, instead of waiting for a failed attempt', async () => {
    await renderMembersPage();

    const locked = await roleCell('locked@example.test');
    expect(locked.queryByRole('combobox')).not.toBeInTheDocument();
    expect(locked.getByText('Member')).toBeInTheDocument();
  });
});

describe('MembersPage pending invitations', () => {
  beforeEach(() => {
    listMemberships.mockReturnValue({
      data: { status: 200, body: { data: [], meta: { page: 1, pageSize: 50, totalItems: 0, totalPages: 0 } } },
      isLoading: false,
      isFetching: false,
    });
  });

  it('asks the server for pending invitations only, so the results count matches the rendered rows', async () => {
    await renderMembersPage();

    expect(listInvitations).toHaveBeenCalledWith(
      expect.objectContaining({
        queryData: { query: expect.objectContaining({ filters: 'status:eq:pending' }) },
      }),
    );
  });
});
