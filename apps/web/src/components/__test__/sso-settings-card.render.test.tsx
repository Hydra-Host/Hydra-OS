import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  useProviderQuery,
  useUpsertMutation,
  useDeleteMutation,
  useVerifyMutation,
  useRolesQuery,
  useMembersQuery,
  useMappingsQuery,
  useUpsertMappingMutation,
  useDeleteMappingMutation,
  useTestConnectionMutation,
  useOrganizationsQuery,
  toast,
} = vi.hoisted(() => ({
  useMembersQuery: vi.fn(),
  useOrganizationsQuery: vi.fn(),
  useProviderQuery: vi.fn(),
  useUpsertMutation: vi.fn(),
  useDeleteMutation: vi.fn(),
  useVerifyMutation: vi.fn(),
  useRolesQuery: vi.fn(),
  useMappingsQuery: vi.fn(),
  useUpsertMappingMutation: vi.fn(),
  useDeleteMappingMutation: vi.fn(),
  useTestConnectionMutation: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock('sonner', () => ({ toast }));

vi.mock('~/lib/api', () => ({
  tsr: {
    getOrganizationSsoProvider: { useQuery: useProviderQuery },
    upsertOrganizationSsoProvider: { useMutation: useUpsertMutation },
    deleteOrganizationSsoProvider: { useMutation: useDeleteMutation },
    verifyOrganizationSsoDomain: { useMutation: useVerifyMutation },
    listOrganizationRoles: { useQuery: useRolesQuery },
    getOrganizationMemberships: { useQuery: useMembersQuery },
    listPermissions: { useQuery: () => ({ data: { status: 200, body: [] }, isLoading: false }) },
    listOrganizations: { useQuery: useOrganizationsQuery },
    listSsoRoleMappings: { useQuery: useMappingsQuery },
    upsertSsoRoleMapping: { useMutation: useUpsertMappingMutation },
    deleteSsoRoleMapping: { useMutation: useDeleteMappingMutation },
    testOrganizationSsoConnection: { useMutation: useTestConnectionMutation },
  },
}));

vi.mock('@repo/auth/client', () => ({
  useSession: () => ({ data: { user: { id: 'user-admin', email: 'admin@example.com' } } }),
}));

vi.mock('~/hooks/use-permissions', () => ({ usePermissions: () => ({ permissions: new Set<string>() }) }));

import { SsoSettingsCard } from '../sso-settings-card';

const verification = {
  status: 'verified' as 'verified' | 'pending' | 'superseded',
  recordName: '_hydraos-sso.example.com',
  recordValue: 'hydraos-sso-verification=abc123',
  verifiedAt: new Date('2026-01-01') as Date | null,
};

const provider = {
  providerId: 'org-org-1',
  issuer: 'https://idp.example.com',
  domain: 'example.com',
  exactDomain: false,
  clientId: 'hydraos-sso',
  enabled: true,
  required: false,
  rolesClaimName: null as string | null,
  defaultRoleId: null as string | null,
  strict: false,
  breakGlassUserId: null as string | null,
  demoteOnMissingClaim: false,
  domainVerification: verification,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-02'),
};

const roles = [
  { id: 'role-member', name: 'Member', isOwnerCapable: false },
  { id: 'role-member-plus', name: 'Member Plus', isOwnerCapable: false },
  { id: 'role-admin', name: 'Admin', isOwnerCapable: false },
  { id: 'role-owner', name: 'Owner', isOwnerCapable: true },
];

const members = [
  { userId: 'user-owner', assignedRoleId: 'role-owner', user: { email: 'owner@example.com' } },
  { userId: 'user-admin', assignedRoleId: 'role-admin', user: { email: 'admin@example.com' } },
];

const mapping = {
  id: 'mapping-1',
  externalValue: 'Idp-Admin',
  internalRoleId: 'role-admin',
  internalRoleName: 'Admin',
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
};

// ts-rest's query throws every non-2xx response, so "no provider yet" arrives as an error, not as data.
type ProviderBody = Omit<typeof provider, 'enabled' | 'required'> & { enabled: boolean; required: boolean };

function mockQuery(body: ProviderBody | null) {
  const base = { isLoading: false, isPending: false, refetch: vi.fn() };
  if (body) return { ...base, data: { status: 200, body }, error: null, isError: false };
  return {
    ...base,
    data: undefined,
    error: { status: 404, body: { message: 'No SSO provider is configured for this organization' } },
    isError: true,
  };
}

function organizationsWithRole(organizationId: string, assignedRoleId: string | null) {
  return { data: { status: 200, body: { data: [{ id: organizationId, assignedRoleId }] } } };
}

type CardProps = { organizationId: string; canConfigure: boolean; canManageIdentityProvider?: boolean };

function cardElement({ canManageIdentityProvider = true, ...props }: CardProps, queryClient: QueryClient) {
  return (
    <QueryClientProvider client={queryClient}>
      <SsoSettingsCard {...props} canManageIdentityProvider={canManageIdentityProvider} />
    </QueryClientProvider>
  );
}

function renderCard(props: CardProps, queryClient = new QueryClient()) {
  return render(cardElement(props, queryClient));
}

const IDENTITY_INPUT_LABELS = ['Issuer URL', 'Email Domain', 'Client ID', 'Client Secret', 'Roles claim name'];

function fillEmptyForm() {
  fireEvent.change(screen.getByLabelText('Issuer URL'), { target: { value: 'https://idp.example.com' } });
  fireEvent.change(screen.getByLabelText('Email Domain'), { target: { value: 'example.com' } });
  fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'hydraos-sso' } });
  fireEvent.change(screen.getByLabelText('Client Secret'), { target: { value: 'super-secret' } });
}

// The role picker is a Base UI Select, which opens its portaled popup on a pointerdown/pointerup
// pair rather than a plain click.
function openSelect(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, pointerId: 1 });
  fireEvent.pointerUp(trigger, { button: 0, pointerId: 1 });
  fireEvent.click(trigger);
}

function selectOption(label: string) {
  const option = screen.getAllByRole('option').find((node) => node.textContent === label);
  if (!option) throw new Error(`No option with text "${label}"`);
  fireEvent.pointerDown(option, { button: 0, pointerId: 1 });
  fireEvent.pointerUp(option, { button: 0, pointerId: 1 });
  fireEvent.click(option);
}

describe('SsoSettingsCard render', () => {
  beforeEach(() => {
    useProviderQuery.mockReset();
    useUpsertMutation.mockReset();
    useDeleteMutation.mockReset();
    useVerifyMutation.mockReset();
    useRolesQuery.mockReset();
    useMappingsQuery.mockReset();
    useUpsertMappingMutation.mockReset();
    useDeleteMappingMutation.mockReset();
    toast.success.mockReset();
    toast.error.mockReset();
    toast.warning.mockReset();

    useProviderQuery.mockReturnValue(mockQuery(null));
    useUpsertMutation.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
    useDeleteMutation.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
    useVerifyMutation.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
    useRolesQuery.mockReturnValue({ data: { status: 200, body: roles }, isLoading: false, isError: false });
    useMembersQuery.mockReset();
    useMembersQuery.mockReturnValue({ data: { status: 200, body: { data: members } }, isLoading: false });
    useMappingsQuery.mockReturnValue({ data: { status: 200, body: [] }, isLoading: false, isError: false });
    useUpsertMappingMutation.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
    useDeleteMappingMutation.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
    useTestConnectionMutation.mockReset();
    useTestConnectionMutation.mockReturnValue({ mutateAsync: vi.fn(), isPending: false });
    useOrganizationsQuery.mockReset();
    useOrganizationsQuery.mockReturnValue(organizationsWithRole('org-1', null));
  });

  it('renders nothing without the configure-sso permission', () => {
    const { container } = renderCard({ organizationId: 'org-1', canConfigure: false });
    expect(container.firstChild).toBeNull();
  });

  it('shows the empty first-time form, not an error, when the API answers 404', () => {
    renderCard({ organizationId: 'org-1', canConfigure: true });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Issuer URL')).toHaveValue('');
    expect(screen.getByRole('button', { name: /save sso settings/i })).toBeInTheDocument();
  });

  it('shows the shared callback url in the empty state', () => {
    renderCard({ organizationId: 'org-1', canConfigure: true });
    expect(screen.getByText(`${window.location.origin}/api/v1/auth/sso/callback`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /remove sso provider/i })).not.toBeInTheDocument();
  });

  it('always calls out the Entra tenant-specific issuer and Optional Claim requirements', () => {
    renderCard({ organizationId: 'org-1', canConfigure: true });
    expect(screen.getByText(/tenant-specific issuer/i)).toBeInTheDocument();
    expect(screen.getByText(/Optional Claim/i)).toBeInTheDocument();
  });

  it('populates the form from the provider and leaves the secret blank', async () => {
    useProviderQuery.mockReturnValue(mockQuery(provider));
    renderCard({ organizationId: 'org-1', canConfigure: true });

    expect(await screen.findByDisplayValue('https://idp.example.com')).toBeInTheDocument();
    expect(screen.getByDisplayValue('example.com')).toBeInTheDocument();
    expect(screen.getByDisplayValue('hydraos-sso')).toBeInTheDocument();
    expect(screen.getByLabelText('Client Secret')).toHaveValue('');
    expect(screen.getByRole('button', { name: /remove sso provider/i })).toBeInTheDocument();
    expect(screen.getByText(`${window.location.origin}/api/v1/auth/sso/callback`)).toBeInTheDocument();
  });

  it('shows an error state with retry instead of the empty form when the provider fetch fails', () => {
    const refetch = vi.fn();
    useProviderQuery.mockReturnValue({
      data: undefined,
      error: { status: 500, body: { message: 'boom' } },
      isLoading: false,
      isPending: false,
      isError: true,
      refetch,
    });
    renderCard({ organizationId: 'org-1', canConfigure: true });

    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load the SSO configuration.');
    expect(screen.queryByLabelText('Issuer URL')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save sso settings/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalled();
  });

  it('asks for confirmation before enabling required mode and cancel leaves it off', async () => {
    useProviderQuery.mockReturnValue(mockQuery({ ...provider, required: false }));
    renderCard({ organizationId: 'org-1', canConfigure: true });
    await screen.findByDisplayValue('example.com');

    const requiredCheckbox = screen.getByRole('checkbox', { name: 'Require SSO' });
    fireEvent.click(requiredCheckbox);

    expect(await screen.findByText('Require SSO sign-in?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByText('Require SSO sign-in?')).not.toBeInTheDocument());
    expect(requiredCheckbox).toHaveAttribute('aria-checked', 'false');
  });

  it('sets required only after the confirmation is accepted', async () => {
    useProviderQuery.mockReturnValue(mockQuery({ ...provider, required: false }));
    renderCard({ organizationId: 'org-1', canConfigure: true });
    await screen.findByDisplayValue('example.com');

    const requiredCheckbox = screen.getByRole('checkbox', { name: 'Require SSO' });
    fireEvent.click(requiredCheckbox);

    expect(await screen.findByText('Require SSO sign-in?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Require SSO' }));

    await waitFor(() => expect(requiredCheckbox).toHaveAttribute('aria-checked', 'true'));
  });

  it('saves the entered configuration and invalidates the provider query on success', async () => {
    const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: provider });
    useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
    const queryClient = new QueryClient();
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');
    renderCard({ organizationId: 'org-1', canConfigure: true }, queryClient);

    fillEmptyForm();
    fireEvent.click(screen.getByRole('button', { name: /save sso settings/i }));

    await waitFor(() =>
      expect(upsertMutateAsync).toHaveBeenCalledWith({
        body: {
          issuer: 'https://idp.example.com',
          domain: 'example.com',
          clientId: 'hydraos-sso',
          clientSecret: 'super-secret',
          enabled: false,
          required: false,
          rolesClaimName: null,
          exactDomain: false,
          defaultRoleId: null,
          strict: false,
          breakGlassUserId: null,
          demoteOnMissingClaim: false,
        },
      }),
    );
    await waitFor(() => expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['organization-sso-provider'] }));
    expect(await screen.findByText('SSO settings saved!')).toBeInTheDocument();
  });

  it('omits clientSecret from the upsert body when left blank with a stored secret', async () => {
    useProviderQuery.mockReturnValue(mockQuery(provider));
    const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: provider });
    useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
    renderCard({ organizationId: 'org-1', canConfigure: true });

    await screen.findByDisplayValue('https://idp.example.com');
    fireEvent.click(screen.getByRole('button', { name: /save sso settings/i }));

    await waitFor(() =>
      expect(upsertMutateAsync).toHaveBeenCalledWith({
        body: {
          issuer: 'https://idp.example.com',
          domain: 'example.com',
          clientId: 'hydraos-sso',
          enabled: true,
          required: false,
          rolesClaimName: null,
          exactDomain: false,
          defaultRoleId: null,
          strict: false,
          breakGlassUserId: null,
          demoteOnMissingClaim: false,
        },
      }),
    );
    const [firstCall] = upsertMutateAsync.mock.calls;
    expect(firstCall?.[0].body).not.toHaveProperty('clientSecret');
  });

  it('renders the api message inline when the save fails with 400', async () => {
    const upsertMutateAsync = vi.fn().mockResolvedValue({
      status: 400,
      body: { message: 'Consumer email domains cannot be used for organization SSO' },
    });
    useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
    renderCard({ organizationId: 'org-1', canConfigure: true });

    fillEmptyForm();
    fireEvent.click(screen.getByRole('button', { name: /save sso settings/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Consumer email domains cannot be used for organization SSO',
    );
    expect(screen.queryByText('SSO settings saved!')).not.toBeInTheDocument();
  });

  it('renders a conflict message inline when the save fails with 409', async () => {
    const upsertMutateAsync = vi.fn().mockResolvedValue({
      status: 409,
      body: { message: 'An SSO provider is already configured for this organization' },
    });
    useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
    const queryClient = new QueryClient();
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');
    renderCard({ organizationId: 'org-1', canConfigure: true }, queryClient);

    fillEmptyForm();
    fireEvent.click(screen.getByRole('button', { name: /save sso settings/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'An SSO provider is already configured for this organization',
    );
    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  describe('exact domain and default role', () => {
    const saveButton = () => screen.getByRole('button', { name: /save sso settings/i });

    it('shows the exact-domain checkbox and the default-role picker in the first-time form', () => {
      renderCard({ organizationId: 'org-1', canConfigure: true });

      expect(screen.getByRole('checkbox', { name: 'Match this domain only' })).toHaveAttribute('aria-checked', 'false');
      expect(screen.getByLabelText('Default role')).toHaveTextContent('Member');
      expect(useRolesQuery).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ['organization-roles', 'org-1'], enabled: true }),
      );
    });

    it('populates both fields from the provider', async () => {
      useProviderQuery.mockReturnValue(mockQuery({ ...provider, exactDomain: true, defaultRoleId: 'role-admin' }));
      renderCard({ organizationId: 'org-1', canConfigure: true });
      await screen.findByDisplayValue('example.com');

      expect(screen.getByRole('checkbox', { name: 'Match this domain only' })).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByLabelText('Default role')).toHaveTextContent('Admin');
    });

    it('saves the three strict options in the upsert body', async () => {
      useProviderQuery.mockReturnValue(
        mockQuery({ ...provider, required: true, rolesClaimName: 'roles', defaultRoleId: 'role-admin' }),
      );
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: provider });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      await screen.findByDisplayValue('https://idp.example.com');
      fireEvent.click(screen.getByRole('checkbox', { name: 'Strict mode' }));
      fireEvent.click(screen.getByRole('button', { name: 'Turn on strict mode' }));
      openSelect(screen.getByLabelText('Break-glass account'));
      selectOption('owner@example.com');
      fireEvent.click(screen.getByRole('checkbox', { name: 'Demote when the role claim is missing' }));
      fireEvent.click(saveButton());

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({
          body: expect.objectContaining({
            strict: true,
            breakGlassUserId: 'user-owner',
            demoteOnMissingClaim: true,
          }),
        }),
      );
    });

    it('shows the break-glass message and sends no request for strict mode with no account', async () => {
      useProviderQuery.mockReturnValue(mockQuery({ ...provider, required: true }));
      const upsertMutateAsync = vi.fn();
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      await screen.findByDisplayValue('https://idp.example.com');
      fireEvent.click(screen.getByRole('checkbox', { name: 'Strict mode' }));
      fireEvent.click(screen.getByRole('button', { name: 'Turn on strict mode' }));
      fireEvent.click(saveButton());

      expect(await screen.findByText('Select a break-glass account')).toBeInTheDocument();
      expect(upsertMutateAsync).not.toHaveBeenCalled();
    });

    it('shows the default role message and sends no request for demotion with no default role', async () => {
      useProviderQuery.mockReturnValue(mockQuery({ ...provider, rolesClaimName: 'roles' }));
      const upsertMutateAsync = vi.fn();
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      await screen.findByDisplayValue('https://idp.example.com');
      fireEvent.click(screen.getByRole('checkbox', { name: 'Demote when the role claim is missing' }));
      fireEvent.click(saveButton());

      expect(await screen.findByText('Select a default role to turn on demotion')).toBeInTheDocument();
      expect(upsertMutateAsync).not.toHaveBeenCalled();
    });

    it('sends strict false while the domain is not verified', async () => {
      useProviderQuery.mockReturnValue(
        mockQuery({
          ...provider,
          required: true,
          strict: true,
          breakGlassUserId: 'user-owner',
          domainVerification: { ...verification, status: 'pending', verifiedAt: null },
        }),
      );
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: provider });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      await screen.findByDisplayValue('https://idp.example.com');
      fireEvent.click(saveButton());

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({
          body: expect.objectContaining({ strict: false, required: false, breakGlassUserId: 'user-owner' }),
        }),
      );
    });

    it('saves exactDomain true and the selected default role', async () => {
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: provider });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      fillEmptyForm();
      fireEvent.click(screen.getByRole('checkbox', { name: 'Match this domain only' }));
      openSelect(screen.getByLabelText('Default role'));
      selectOption('Member Plus');
      fireEvent.click(saveButton());

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({
          body: expect.objectContaining({ exactDomain: true, defaultRoleId: 'role-member-plus' }),
        }),
      );
    });

    it('sends defaultRoleId null after the picker is cleared', async () => {
      useProviderQuery.mockReturnValue(mockQuery({ ...provider, defaultRoleId: 'role-admin' }));
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: provider });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });
      await screen.findByDisplayValue('example.com');

      const picker = screen.getByLabelText('Default role');
      expect(picker).toHaveTextContent('Admin');
      fireEvent.pointerDown(within(picker).getByRole('button'));
      await waitFor(() => expect(picker).toHaveTextContent('Member'));
      fireEvent.click(saveButton());

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({
          body: expect.objectContaining({ exactDomain: false, defaultRoleId: null }),
        }),
      );
    });

    it('keeps the stored default role on a save that does not touch the picker', async () => {
      useProviderQuery.mockReturnValue(mockQuery({ ...provider, exactDomain: true, defaultRoleId: 'role-admin' }));
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: provider });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });
      await screen.findByDisplayValue('example.com');

      fireEvent.click(saveButton());

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({
          body: expect.objectContaining({ exactDomain: true, defaultRoleId: 'role-admin' }),
        }),
      );
    });

    it('shows a loading label, not the role id, for a stored default role while the roles load', async () => {
      useProviderQuery.mockReturnValue(mockQuery({ ...provider, defaultRoleId: 'role-admin' }));
      useRolesQuery.mockReturnValue({ data: undefined, isLoading: true, isError: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });
      await screen.findByDisplayValue('example.com');

      expect(screen.getByLabelText('Default role')).toHaveTextContent('Loading roles...');
      expect(screen.getByLabelText('Default role')).not.toHaveTextContent('role-admin');
    });

    it('shows that the role is not available, not the role id, when the roles request fails', async () => {
      useProviderQuery.mockReturnValue(mockQuery({ ...provider, defaultRoleId: 'role-admin' }));
      useRolesQuery.mockReturnValue({ data: undefined, isLoading: false, isError: true });
      renderCard({ organizationId: 'org-1', canConfigure: true });
      await screen.findByDisplayValue('example.com');

      expect(screen.getByLabelText('Default role')).toHaveTextContent('Role not available');
      expect(screen.getByLabelText('Default role')).not.toHaveTextContent('role-admin');
    });

    it('leaves owner-capable roles out of the default-role picker', () => {
      renderCard({ organizationId: 'org-1', canConfigure: true });

      openSelect(screen.getByLabelText('Default role'));

      const optionLabels = screen.getAllByRole('option').map((option) => option.textContent);
      expect(optionLabels).toEqual(['Member', 'Member Plus', 'Admin']);
    });

    it('renders the api message inline when the save answers 403', async () => {
      const upsertMutateAsync = vi.fn().mockResolvedValue({
        status: 403,
        body: { message: 'Cannot grant permissions you do not hold: device:write' },
      });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      fillEmptyForm();
      openSelect(screen.getByLabelText('Default role'));
      selectOption('Admin');
      fireEvent.click(saveButton());

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Cannot grant permissions you do not hold: device:write',
      );
      expect(screen.queryByText('SSO settings saved!')).not.toBeInTheDocument();
    });
  });

  it('deletes the provider after the alert dialog confirmation and shows the empty state', async () => {
    let deleted = false;
    const base = { isLoading: false, isPending: false, refetch: vi.fn() };
    useProviderQuery.mockImplementation(() =>
      deleted
        ? {
            ...base,
            // react-query v5 retains the last successful `data` across a refetch that 404s —
            // the invalidated query's 404 must still win over this stale, retained provider.
            data: { status: 200, body: provider },
            error: { status: 404, body: { message: 'No SSO provider is configured for this organization' } },
            isError: true,
          }
        : mockQuery(provider),
    );
    const deleteMutateAsync = vi.fn().mockImplementation(() => {
      deleted = true;
      return Promise.resolve({ status: 200, body: {} });
    });
    useDeleteMutation.mockReturnValue({ mutateAsync: deleteMutateAsync, isPending: false });
    const queryClient = new QueryClient();
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');
    renderCard({ organizationId: 'org-1', canConfigure: true }, queryClient);

    await screen.findByDisplayValue('https://idp.example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Remove SSO provider' }));

    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove SSO provider' }));

    await waitFor(() => expect(deleteMutateAsync).toHaveBeenCalledWith({ body: {} }));
    await waitFor(() => expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['organization-sso-provider'] }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /remove sso provider/i })).not.toBeInTheDocument());
    expect(screen.getByLabelText('Issuer URL')).toHaveValue('');
  });

  describe('owner lock', () => {
    const strictProvider = {
      ...provider,
      required: true,
      strict: true,
      breakGlassUserId: 'user-owner',
      rolesClaimName: 'roles',
    };
    const STRICT_PROVIDER_HINT = /While strict mode is on, only an owner can change the identity provider/;
    const STRICT_OPTIONS_HINT = /Only an owner can change strict mode or the break-glass account\./;

    const strictProviderInputs = () =>
      ['Issuer URL', 'Email Domain', 'Client ID', 'Client Secret', 'Roles claim name'].map((label) =>
        screen.getByLabelText(label),
      );
    const strictProviderCheckboxes = () =>
      ['Match this domain only', 'Enable SSO sign-in', 'Require SSO'].map((name) =>
        screen.getByRole('checkbox', { name }),
      );
    const strictOptionCheckbox = () => screen.getByRole('checkbox', { name: 'Strict mode' });
    const removeButton = () => screen.getByRole('button', { name: 'Remove SSO provider' });

    async function renderStored(stored: ProviderBody) {
      useProviderQuery.mockReturnValue(mockQuery(stored));
      renderCard({ organizationId: 'org-1', canConfigure: true });
      await screen.findByDisplayValue('example.com');
    }

    async function renderCardAs(roleId: string | null, stored: ProviderBody) {
      useOrganizationsQuery.mockReturnValue(organizationsWithRole('org-1', roleId));
      await renderStored(stored);
    }

    function expectStrictProviderControlsEnabled() {
      for (const input of strictProviderInputs()) expect(input).not.toBeDisabled();
      for (const checkbox of strictProviderCheckboxes()) expect(checkbox).not.toHaveAttribute('aria-disabled', 'true');
      expect(removeButton()).not.toBeDisabled();
      expect(screen.queryByText(STRICT_PROVIDER_HINT)).not.toBeInTheDocument();
    }

    function expectStrictOptionsEnabled() {
      expect(strictOptionCheckbox()).not.toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByLabelText('Break-glass account')).not.toBeDisabled();
      expect(screen.queryByText(STRICT_OPTIONS_HINT)).not.toBeInTheDocument();
    }

    it('disables each change that the hub refuses for a role that is not owner-capable while strict mode is on', async () => {
      await renderCardAs('role-admin', strictProvider);

      for (const input of strictProviderInputs()) expect(input).toBeDisabled();
      for (const checkbox of strictProviderCheckboxes()) expect(checkbox).toHaveAttribute('aria-disabled', 'true');
      expect(removeButton()).toBeDisabled();
      expect(strictOptionCheckbox()).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByLabelText('Break-glass account')).toBeDisabled();
      expect(screen.getAllByText(STRICT_PROVIDER_HINT)).toHaveLength(1);
      expect(screen.getByText(STRICT_OPTIONS_HINT)).toBeInTheDocument();
    });

    it('leaves each change that the hub allows for that role while strict mode is on', async () => {
      await renderCardAs('role-admin', strictProvider);

      expect(screen.getByLabelText('Default role')).not.toBeDisabled();
      expect(screen.getByRole('checkbox', { name: 'Demote when the role claim is missing' })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      );
      expect(screen.getByRole('button', { name: /save sso settings/i })).not.toBeDisabled();
      expect(screen.getByRole('button', { name: 'Add mapping' })).not.toBeDisabled();
      expect(screen.getByRole('button', { name: 'Test SSO Connection' })).not.toBeDisabled();
    });

    it('locks only the two strict options for a role that is not owner-capable while strict mode is off', async () => {
      await renderCardAs('role-admin', { ...provider, required: true });

      expectStrictProviderControlsEnabled();
      expect(strictOptionCheckbox()).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByLabelText('Break-glass account')).toBeDisabled();
      expect(screen.getByText(STRICT_OPTIONS_HINT)).toBeInTheDocument();
    });

    it('leaves each control enabled for an owner-capable role while strict mode is on', async () => {
      await renderCardAs('role-owner', strictProvider);

      expectStrictProviderControlsEnabled();
      expectStrictOptionsEnabled();
    });

    it('leaves each control enabled for a managed role while strict mode is on', async () => {
      await renderCardAs(null, strictProvider);

      expectStrictProviderControlsEnabled();
      expectStrictOptionsEnabled();
    });

    it.each([
      ['the organization of the caller is not in the loaded rows', organizationsWithRole('org-2', 'role-admin')],
      ['the organizations did not load', { data: undefined }],
    ])('leaves each control enabled while strict mode is on when %s', async (_case, organizations) => {
      useOrganizationsQuery.mockReturnValue(organizations);
      await renderStored(strictProvider);

      expectStrictProviderControlsEnabled();
      expectStrictOptionsEnabled();
    });

    it('leaves each control enabled while strict mode is on when the roles did not load', async () => {
      useRolesQuery.mockReturnValue({ data: undefined, isLoading: false, isError: true });
      await renderCardAs('role-admin', strictProvider);

      expectStrictProviderControlsEnabled();
      expectStrictOptionsEnabled();
    });
  });

  describe('domain verification', () => {
    const pendingProvider = (overrides: Partial<typeof verification> = {}): ProviderBody => ({
      ...provider,
      enabled: false,
      domainVerification: { ...verification, status: 'pending', verifiedAt: null, ...overrides },
    });

    it('shows the record to publish, a Verify button and disabled Enable and Require while pending', async () => {
      useProviderQuery.mockReturnValue(mockQuery(pendingProvider()));
      renderCard({ organizationId: 'org-1', canConfigure: true });

      expect(await screen.findByText('Pending verification')).toBeInTheDocument();
      expect(screen.getByText('_hydraos-sso.example.com')).toBeInTheDocument();
      expect(screen.getByText('hydraos-sso-verification=abc123')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Copy record name' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Copy record value' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Verify domain' })).toBeEnabled();
      const enabledBox = screen.getByRole('checkbox', { name: 'Enable SSO sign-in' });
      const requiredBox = screen.getByRole('checkbox', { name: 'Require SSO' });
      expect(enabledBox).toHaveAttribute('aria-disabled', 'true');
      expect(requiredBox).toHaveAttribute('aria-disabled', 'true');
    });

    it('enables the checkboxes and hides the record once verified', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      renderCard({ organizationId: 'org-1', canConfigure: true });

      expect(await screen.findByText('Verified')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Verify domain' })).not.toBeInTheDocument();
      const enabledBox = screen.getByRole('checkbox', { name: 'Enable SSO sign-in' });
      const requiredBox = screen.getByRole('checkbox', { name: 'Require SSO' });
      expect(enabledBox).not.toHaveAttribute('aria-disabled', 'true');
      expect(requiredBox).not.toHaveAttribute('aria-disabled', 'true');
    });

    it('disables the checkboxes and explains the reset when the domain is edited', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      renderCard({ organizationId: 'org-1', canConfigure: true });
      await screen.findByDisplayValue('example.com');

      fireEvent.change(screen.getByLabelText('Email Domain'), { target: { value: 'other.example.com' } });

      expect(await screen.findByText(/Changing the domain resets verification/)).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'Enable SSO sign-in' })).toHaveAttribute('aria-disabled', 'true');
    });

    it('saves with SSO off when the domain was edited', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: provider });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });
      await screen.findByDisplayValue('example.com');

      fireEvent.change(screen.getByLabelText('Email Domain'), { target: { value: 'other.example.com' } });
      fireEvent.click(screen.getByRole('button', { name: /save sso settings/i }));

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({
          body: expect.objectContaining({ domain: 'other.example.com', enabled: false, required: false }),
        }),
      );
    });

    it('disables Verify and shows a hint while other settings have unsaved edits', async () => {
      useProviderQuery.mockReturnValue(mockQuery(pendingProvider()));
      const verify = vi.fn();
      useVerifyMutation.mockReturnValue({ mutateAsync: verify, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });
      await screen.findByDisplayValue('hydraos-sso');

      fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'other-client' } });

      expect(await screen.findByText('Save your changes before you verify the domain.')).toBeInTheDocument();
      const verifyButton = screen.getByRole('button', { name: 'Verify domain' });
      expect(verifyButton).toBeDisabled();
      fireEvent.click(verifyButton);
      expect(verify).not.toHaveBeenCalled();
    });

    it('keeps the settings fields read-only from the verify click until the provider refresh ends', async () => {
      useProviderQuery.mockReturnValue(mockQuery({ ...pendingProvider(), defaultRoleId: 'role-admin' }));
      let answer: (value: unknown) => void = () => {};
      const verify = vi.fn().mockReturnValue(new Promise((resolve) => (answer = resolve)));
      useVerifyMutation.mockReturnValue({ mutateAsync: verify, isPending: false });
      const queryClient = new QueryClient();
      let finishRefresh: () => void = () => {};
      vi.spyOn(queryClient, 'invalidateQueries').mockReturnValue(new Promise<void>((resolve) => (finishRefresh = resolve)));
      renderCard({ organizationId: 'org-1', canConfigure: true }, queryClient);

      fireEvent.click(await screen.findByRole('button', { name: 'Verify domain' }));

      await waitFor(() => expect(screen.getByLabelText('Client ID')).toBeDisabled());
      const picker = screen.getByLabelText('Default role');
      expect(within(picker).queryByRole('button')).not.toBeInTheDocument();
      expect(picker).toHaveTextContent('Admin');
      answer({
        status: 200,
        body: { status: 'verified', recordName: 'n', recordValue: 'v', reason: null, verifiedAt: new Date() },
      });
      await waitFor(() => expect(toast.success).toHaveBeenCalled());
      expect(screen.getByLabelText('Client ID')).toBeDisabled();

      finishRefresh();
      await waitFor(() => expect(screen.getByLabelText('Client ID')).toBeEnabled());
      expect(screen.getByLabelText('Client ID')).toHaveValue('hydraos-sso');
    });

    it('keeps Verify enabled without a hint while the form is clean', async () => {
      useProviderQuery.mockReturnValue(mockQuery(pendingProvider()));
      renderCard({ organizationId: 'org-1', canConfigure: true });

      expect(await screen.findByRole('button', { name: 'Verify domain' })).toBeEnabled();
      expect(screen.queryByText('Save your changes before you verify the domain.')).not.toBeInTheDocument();
    });

    it('verifies, toasts success and refreshes the provider', async () => {
      useProviderQuery.mockReturnValue(mockQuery(pendingProvider()));
      const verify = vi.fn().mockResolvedValue({
        status: 200,
        body: { status: 'verified', recordName: 'n', recordValue: 'v', reason: null, verifiedAt: new Date() },
      });
      useVerifyMutation.mockReturnValue({ mutateAsync: verify, isPending: false });
      const queryClient = new QueryClient();
      const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');
      renderCard({ organizationId: 'org-1', canConfigure: true }, queryClient);

      fireEvent.click(await screen.findByRole('button', { name: 'Verify domain' }));

      await waitFor(() => expect(verify).toHaveBeenCalledWith({ body: {} }));
      await waitFor(() => expect(toast.success).toHaveBeenCalled());
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['organization-sso-provider'] });
    });

    it('shows the pending reason inline when the record is not published yet', async () => {
      useProviderQuery.mockReturnValue(mockQuery(pendingProvider()));
      const verify = vi.fn().mockResolvedValue({
        status: 200,
        body: {
          status: 'pending',
          recordName: 'n',
          recordValue: 'v',
          reason: 'No TXT record was found at _hydraos-sso.example.com.',
          verifiedAt: null,
        },
      });
      useVerifyMutation.mockReturnValue({ mutateAsync: verify, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      fireEvent.click(await screen.findByRole('button', { name: 'Verify domain' }));

      expect(await screen.findByRole('status')).toHaveTextContent('No TXT record was found');
      expect(toast.warning).toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
    });

    it('shows the api message when verification is rate limited', async () => {
      useProviderQuery.mockReturnValue(mockQuery(pendingProvider()));
      const verify = vi.fn().mockResolvedValue({ status: 429, body: { message: 'Too many attempts. Slow down.' } });
      useVerifyMutation.mockReturnValue({ mutateAsync: verify, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      fireEvent.click(await screen.findByRole('button', { name: 'Verify domain' }));

      expect(await screen.findByRole('status')).toHaveTextContent('Too many attempts. Slow down.');
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('locks the Verify button while a verification is in flight', async () => {
      useProviderQuery.mockReturnValue(mockQuery(pendingProvider()));
      useVerifyMutation.mockReturnValue({ mutateAsync: vi.fn().mockReturnValue(new Promise(() => {})), isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      fireEvent.click(await screen.findByRole('button', { name: 'Verify domain' }));

      expect(await screen.findByRole('button', { name: 'Verifying...' })).toBeDisabled();
    });

    it('explains a superseded claim', async () => {
      useProviderQuery.mockReturnValue(mockQuery(pendingProvider({ status: 'superseded' })));
      renderCard({ organizationId: 'org-1', canConfigure: true });

      expect(await screen.findByText('Claimed by another organization')).toBeInTheDocument();
      expect(screen.getByText(/Another organization verified this domain/)).toBeInTheDocument();
    });

    it('tells a first-time user the record appears after saving', () => {
      renderCard({ organizationId: 'org-1', canConfigure: true });
      expect(screen.getByText(/Save these settings to get the DNS record/)).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'Enable SSO sign-in' })).toHaveAttribute('aria-disabled', 'true');
    });
  });

  describe('SSO role mapping', () => {
    it('does not render the role-sync section before a provider has been saved', () => {
      renderCard({ organizationId: 'org-1', canConfigure: true });
      expect(screen.queryByTestId('sso-role-mappings')).not.toBeInTheDocument();
    });

    it('lists existing role mappings once a provider is configured', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      useMappingsQuery.mockReturnValue({ data: { status: 200, body: [mapping] }, isLoading: false, isError: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      const section = await screen.findByTestId('sso-role-mappings');
      expect(within(section).getByText('Idp-Admin')).toBeInTheDocument();
      expect(within(section).getByText('Admin')).toBeInTheDocument();
    });

    it('shows an error message when mappings fail to load', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      useMappingsQuery.mockReturnValue({ data: undefined, isLoading: false, isError: true });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      const section = await screen.findByTestId('sso-role-mappings');
      expect(within(section).getByText('Failed to load role mappings.')).toBeInTheDocument();
    });

    it('says there are no mappings yet when the list is empty', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      renderCard({ organizationId: 'org-1', canConfigure: true });

      const section = await screen.findByTestId('sso-role-mappings');
      expect(within(section).getByText('No role mappings yet.')).toBeInTheDocument();
    });

    it('deletes a mapping and invalidates the mappings query', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      useMappingsQuery.mockReturnValue({ data: { status: 200, body: [mapping] }, isLoading: false, isError: false });
      const deleteMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: { success: true } });
      useDeleteMappingMutation.mockReturnValue({ mutateAsync: deleteMutateAsync, isPending: false });
      const queryClient = new QueryClient();
      const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');
      renderCard({ organizationId: 'org-1', canConfigure: true }, queryClient);

      const section = await screen.findByTestId('sso-role-mappings');
      fireEvent.click(within(section).getByRole('button', { name: 'Delete mapping for Idp-Admin' }));

      await waitFor(() => expect(deleteMutateAsync).toHaveBeenCalledWith({ params: { mappingId: 'mapping-1' }, body: {} }));
      await waitFor(() =>
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['sso-role-mappings', 'org-1'] }),
      );
    });

    it('opens an add-mapping form that rejects submission until a role is picked', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      const upsertMutateAsync = vi.fn();
      useUpsertMappingMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      const section = await screen.findByTestId('sso-role-mappings');
      fireEvent.click(within(section).getByRole('button', { name: /add mapping/i }));

      fireEvent.change(within(section).getByLabelText('External role-claim value'), {
        target: { value: 'Idp-Member' },
      });
      fireEvent.click(within(section).getByRole('button', { name: 'Add mapping' }));

      expect(await within(section).findByText('Select a role')).toBeInTheDocument();
      expect(upsertMutateAsync).not.toHaveBeenCalled();
    });

    it('offers every role in the mapping role picker, owner included', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      renderCard({ organizationId: 'org-1', canConfigure: true });

      const section = await screen.findByTestId('sso-role-mappings');
      fireEvent.click(within(section).getByRole('button', { name: /add mapping/i }));
      openSelect(within(section).getByLabelText('Internal role'));

      const optionLabels = screen.getAllByRole('option').map((option) => option.textContent);
      expect(optionLabels).toEqual(expect.arrayContaining(['Member', 'Admin', 'Owner']));
    });

    it('edits a mapping by updating its role, keeping the external value fixed as the upsert key', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      useMappingsQuery.mockReturnValue({ data: { status: 200, body: [mapping] }, isLoading: false, isError: false });
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: mapping });
      useUpsertMappingMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      const section = await screen.findByTestId('sso-role-mappings');
      fireEvent.click(within(section).getByRole('button', { name: 'Edit mapping for Idp-Admin' }));

      const externalValueInput = within(section).getByLabelText('External role-claim value');
      expect(externalValueInput).toHaveValue('Idp-Admin');
      // The external value is the upsert key (providerId + externalValue); editing it would create
      // a second mapping instead of updating this row, so it is locked while editing.
      expect(externalValueInput).toBeDisabled();

      openSelect(within(section).getByLabelText('Internal role'));
      selectOption('Member');
      fireEvent.click(within(section).getByRole('button', { name: 'Save mapping' }));

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({
          body: { externalValue: 'Idp-Admin', internalRoleId: 'role-member' },
        }),
      );
    });

    it('leaves the external value editable when adding a new mapping', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      renderCard({ organizationId: 'org-1', canConfigure: true });

      const section = await screen.findByTestId('sso-role-mappings');
      fireEvent.click(within(section).getByRole('button', { name: /add mapping/i }));

      expect(within(section).getByLabelText('External role-claim value')).toBeEnabled();
    });
  });

  describe('SSO connection test', () => {
    it('does not render the connection-test section before a provider has been saved', () => {
      renderCard({ organizationId: 'org-1', canConfigure: true });
      expect(screen.queryByTestId('sso-connection-test')).not.toBeInTheDocument();
    });

    it('is available once a provider is configured, independent of domain verification', async () => {
      useProviderQuery.mockReturnValue(
        mockQuery({ ...provider, enabled: false, domainVerification: { ...verification, status: 'pending' } }),
      );
      renderCard({ organizationId: 'org-1', canConfigure: true });

      const section = await screen.findByTestId('sso-connection-test');
      expect(within(section).getByRole('button', { name: 'Test SSO Connection' })).toBeEnabled();
    });

    it('runs the test and shows discovery reachable plus a verified role mapping with its timestamp and role name', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      const test = vi.fn().mockResolvedValue({
        status: 200,
        body: {
          discovery: { ok: true, error: null },
          roleMapping: {
            claimNameConfigured: true,
            mappingCount: 2,
            hasOwnerCapableMapping: false,
            status: 'configured-and-verified',
            lastVerifiedAt: new Date('2026-01-05T12:00:00Z'),
            lastResolvedRoleName: 'Admin',
          },
          overallStatus: 'ok',
        },
      });
      useTestConnectionMutation.mockReturnValue({ mutateAsync: test, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      const section = await screen.findByTestId('sso-connection-test');
      fireEvent.click(within(section).getByRole('button', { name: 'Test SSO Connection' }));

      await waitFor(() => expect(test).toHaveBeenCalledWith({ body: {} }));
      expect(await within(section).findByText('Reachable')).toBeInTheDocument();
      expect(within(section).getByText('Verified')).toBeInTheDocument();
      expect(within(section).getByText(/Last resolved to Admin on/)).toBeInTheDocument();
    });

    it('shows discovery unreachable with the error reason and a not-configured role mapping', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      const test = vi.fn().mockResolvedValue({
        status: 200,
        body: {
          discovery: { ok: false, error: 'Issuer did not respond' },
          roleMapping: {
            claimNameConfigured: false,
            mappingCount: 0,
            hasOwnerCapableMapping: false,
            status: 'not-configured',
            lastVerifiedAt: null,
            lastResolvedRoleName: null,
          },
          overallStatus: 'discovery-failed',
        },
      });
      useTestConnectionMutation.mockReturnValue({ mutateAsync: test, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      const section = await screen.findByTestId('sso-connection-test');
      fireEvent.click(within(section).getByRole('button', { name: 'Test SSO Connection' }));

      expect(await within(section).findByText('Unreachable')).toBeInTheDocument();
      expect(within(section).getByText('Issuer did not respond')).toBeInTheDocument();
      expect(within(section).getByText('Not configured')).toBeInTheDocument();
    });

    it('shows an inline error when the test-connection call itself fails', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      const test = vi.fn().mockResolvedValue({ status: 404, body: { message: 'No SSO provider is configured' } });
      useTestConnectionMutation.mockReturnValue({ mutateAsync: test, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      const section = await screen.findByTestId('sso-connection-test');
      fireEvent.click(within(section).getByRole('button', { name: 'Test SSO Connection' }));

      expect(await within(section).findByRole('alert')).toHaveTextContent('No SSO provider is configured');
    });

    it('disables the button and shows a pending label while the test is in flight', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      useTestConnectionMutation.mockReturnValue({ mutateAsync: vi.fn(), isPending: true });
      renderCard({ organizationId: 'org-1', canConfigure: true });

      expect(await screen.findByRole('button', { name: 'Testing...' })).toBeDisabled();
    });
  });

  describe('identity provider permission', () => {
    const lockedProps = { organizationId: 'org-1', canConfigure: true, canManageIdentityProvider: false };
    const providerWithRolesClaim: ProviderBody = { ...provider, rolesClaimName: 'roles' };

    it('enables each identity input and shows the remove button with the permission', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      renderCard({ organizationId: 'org-1', canConfigure: true, canManageIdentityProvider: true });
      await screen.findByDisplayValue('https://idp.example.com');

      for (const label of IDENTITY_INPUT_LABELS) {
        expect(screen.getByLabelText(label)).toBeEnabled();
      }
      expect(screen.getByRole('button', { name: 'Remove SSO provider' })).toBeInTheDocument();
      expect(screen.queryByText(/with the identity provider permission/)).not.toBeInTheDocument();
    });

    it('disables each identity input and names who can change them without the permission', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      renderCard(lockedProps);
      await screen.findByDisplayValue('https://idp.example.com');

      for (const label of IDENTITY_INPUT_LABELS) {
        expect(screen.getByLabelText(label)).toBeDisabled();
      }
      expect(
        screen.getByText(/Only an Owner, or a member with the identity provider permission, can change/),
      ).toBeInTheDocument();
    });

    it('renders no remove button without the permission', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      renderCard(lockedProps);
      await screen.findByDisplayValue('https://idp.example.com');

      expect(screen.queryByRole('button', { name: /remove sso provider/i })).not.toBeInTheDocument();
    });

    it('keeps the enable and require toggles usable without the permission while sign-in is stored on', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      renderCard(lockedProps);
      await screen.findByDisplayValue('https://idp.example.com');

      const enabledBox = screen.getByRole('checkbox', { name: 'Enable SSO sign-in' });
      const requiredBox = screen.getByRole('checkbox', { name: 'Require SSO' });
      expect(enabledBox).not.toHaveAttribute('aria-disabled', 'true');
      expect(requiredBox).not.toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByRole('button', { name: /save sso settings/i })).toBeEnabled();
      expect(
        screen.getByText('If you turn SSO sign-in off and save, you cannot turn it on again.'),
      ).toBeInTheDocument();
    });

    it('disables the enable toggle and names who can turn sign-in on without the permission while sign-in is stored off', async () => {
      useProviderQuery.mockReturnValue(mockQuery({ ...provider, enabled: false }));
      renderCard(lockedProps);
      await screen.findByDisplayValue('https://idp.example.com');

      const enabledBox = screen.getByRole('checkbox', { name: 'Enable SSO sign-in' });
      expect(enabledBox).toHaveAttribute('aria-disabled', 'true');
      expect(enabledBox).toHaveAttribute('aria-checked', 'false');
      expect(
        screen.getByText(/can change .* verify the domain, turn SSO sign-in on, or remove the provider\./),
      ).toBeInTheDocument();
      expect(screen.queryByText(/you cannot turn it on again/)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Verify domain' })).not.toBeInTheDocument();
    });

    it('lets a member with the permission turn sign-in on while it is stored off', async () => {
      useProviderQuery.mockReturnValue(mockQuery({ ...provider, enabled: false }));
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: provider });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true, canManageIdentityProvider: true });
      await screen.findByDisplayValue('https://idp.example.com');

      const enabledBox = screen.getByRole('checkbox', { name: 'Enable SSO sign-in' });
      expect(enabledBox).not.toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(enabledBox);
      await waitFor(() => expect(enabledBox).toHaveAttribute('aria-checked', 'true'));
      fireEvent.click(screen.getByRole('button', { name: /save sso settings/i }));

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({ body: expect.objectContaining({ enabled: true }) }),
      );
    });

    it('lets a member without the permission check the enable toggle again before the save while sign-in is stored on', async () => {
      useProviderQuery.mockReturnValue(mockQuery(providerWithRolesClaim));
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: providerWithRolesClaim });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard(lockedProps);
      await screen.findByDisplayValue('https://idp.example.com');

      const enabledBox = screen.getByRole('checkbox', { name: 'Enable SSO sign-in' });
      fireEvent.click(enabledBox);
      await waitFor(() => expect(enabledBox).toHaveAttribute('aria-checked', 'false'));
      expect(enabledBox).not.toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(enabledBox);
      await waitFor(() => expect(enabledBox).toHaveAttribute('aria-checked', 'true'));
      fireEvent.click(screen.getByRole('button', { name: /save sso settings/i }));

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({
          body: {
            issuer: 'https://idp.example.com',
            domain: 'example.com',
            exactDomain: false,
            clientId: 'hydraos-sso',
            enabled: true,
            required: false,
            strict: false,
            breakGlassUserId: null,
            demoteOnMissingClaim: false,
            rolesClaimName: 'roles',
            defaultRoleId: null,
          },
        }),
      );
    });

    it('saves a toggle change with the stored identity values and no client secret without the permission', async () => {
      useProviderQuery.mockReturnValue(mockQuery(providerWithRolesClaim));
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: providerWithRolesClaim });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard(lockedProps);
      await screen.findByDisplayValue('https://idp.example.com');

      const enabledBox = screen.getByRole('checkbox', { name: 'Enable SSO sign-in' });
      fireEvent.click(enabledBox);
      await waitFor(() => expect(enabledBox).toHaveAttribute('aria-checked', 'false'));
      fireEvent.click(screen.getByRole('button', { name: /save sso settings/i }));

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({
          body: {
            issuer: 'https://idp.example.com',
            domain: 'example.com',
            exactDomain: false,
            clientId: 'hydraos-sso',
            enabled: false,
            required: false,
            strict: false,
            breakGlassUserId: null,
            demoteOnMissingClaim: false,
            rolesClaimName: 'roles',
            defaultRoleId: null,
          },
        }),
      );
      const [firstCall] = upsertMutateAsync.mock.calls;
      expect(firstCall?.[0].body).not.toHaveProperty('clientSecret');
    });

    it('sends the stored identity values and no client secret when a disabled input was changed anyway', async () => {
      useProviderQuery.mockReturnValue(mockQuery(providerWithRolesClaim));
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: providerWithRolesClaim });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard(lockedProps);
      await screen.findByDisplayValue('https://idp.example.com');

      fireEvent.change(screen.getByLabelText('Issuer URL'), { target: { value: 'https://other-idp.example.com' } });
      fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'other-client' } });
      fireEvent.change(screen.getByLabelText('Client Secret'), { target: { value: 'stale-secret' } });
      fireEvent.change(screen.getByLabelText('Roles claim name'), { target: { value: 'groups' } });
      await waitFor(() => expect(screen.getByLabelText('Client Secret')).toHaveValue('stale-secret'));
      fireEvent.click(screen.getByRole('button', { name: /save sso settings/i }));

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({
          body: {
            issuer: 'https://idp.example.com',
            domain: 'example.com',
            exactDomain: false,
            clientId: 'hydraos-sso',
            enabled: true,
            required: false,
            strict: false,
            breakGlassUserId: null,
            demoteOnMissingClaim: false,
            rolesClaimName: 'roles',
            defaultRoleId: null,
          },
        }),
      );
      const [firstCall] = upsertMutateAsync.mock.calls;
      expect(firstCall?.[0].body).not.toHaveProperty('clientSecret');
    });

    it('drops an invalid unsaved issuer when the permission is lost, so the next toggle save goes through', async () => {
      useProviderQuery.mockReturnValue(mockQuery(providerWithRolesClaim));
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: providerWithRolesClaim });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      const queryClient = new QueryClient();
      const { rerender } = renderCard(
        { organizationId: 'org-1', canConfigure: true, canManageIdentityProvider: true },
        queryClient,
      );
      await screen.findByDisplayValue('https://idp.example.com');

      fireEvent.change(screen.getByLabelText('Issuer URL'), { target: { value: 'not a url' } });
      rerender(cardElement(lockedProps, queryClient));
      await waitFor(() => expect(screen.getByLabelText('Issuer URL')).toHaveValue('https://idp.example.com'));

      const enabledBox = screen.getByRole('checkbox', { name: 'Enable SSO sign-in' });
      fireEvent.click(enabledBox);
      await waitFor(() => expect(enabledBox).toHaveAttribute('aria-checked', 'false'));
      fireEvent.click(screen.getByRole('button', { name: /save sso settings/i }));

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({
          body: {
            issuer: 'https://idp.example.com',
            domain: 'example.com',
            exactDomain: false,
            clientId: 'hydraos-sso',
            enabled: false,
            required: false,
            strict: false,
            breakGlassUserId: null,
            demoteOnMissingClaim: false,
            rolesClaimName: 'roles',
            defaultRoleId: null,
          },
        }),
      );
    });

    it('disables the domain match mode and the default role without the permission and names them', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      renderCard(lockedProps);
      await screen.findByDisplayValue('https://idp.example.com');

      expect(screen.getByRole('checkbox', { name: 'Match this domain only' })).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByLabelText('Default role')).toBeDisabled();
      expect(
        screen.getByText(/can change the issuer, email domain and its match mode, .* roles claim and default role,/),
      ).toBeInTheDocument();
    });

    it('enables the domain match mode and the default role with the permission', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      renderCard({ organizationId: 'org-1', canConfigure: true, canManageIdentityProvider: true });
      await screen.findByDisplayValue('https://idp.example.com');

      expect(screen.getByRole('checkbox', { name: 'Match this domain only' })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      );
      expect(screen.getByLabelText('Default role')).toBeEnabled();
    });

    it('sends the stored domain match mode and default role with a toggle save without the permission', async () => {
      const stored: ProviderBody = { ...provider, exactDomain: true, defaultRoleId: 'role-member-plus' };
      useProviderQuery.mockReturnValue(mockQuery(stored));
      const upsertMutateAsync = vi.fn().mockResolvedValue({ status: 200, body: stored });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard(lockedProps);
      await screen.findByDisplayValue('https://idp.example.com');

      fireEvent.click(screen.getByRole('checkbox', { name: 'Match this domain only' }));
      const enabledBox = screen.getByRole('checkbox', { name: 'Enable SSO sign-in' });
      fireEvent.click(enabledBox);
      await waitFor(() => expect(enabledBox).toHaveAttribute('aria-checked', 'false'));
      fireEvent.click(screen.getByRole('button', { name: /save sso settings/i }));

      await waitFor(() =>
        expect(upsertMutateAsync).toHaveBeenCalledWith({
          body: expect.objectContaining({ enabled: false, exactDomain: true, defaultRoleId: 'role-member-plus' }),
        }),
      );
    });

    it('says single sign-on is not set up and shows no form without a provider and without the permission', () => {
      renderCard(lockedProps);

      expect(
        screen.getByText(
          'Single sign-on is not set up. An Owner, or a member with the identity provider permission, can set it up.',
        ),
      ).toBeInTheDocument();
      for (const label of IDENTITY_INPUT_LABELS) {
        expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
      }
      expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
      expect(screen.queryByRole('button', { name: /save sso settings/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('shows the verification status and record but no verify control without the permission', async () => {
      useProviderQuery.mockReturnValue(
        mockQuery({
          ...provider,
          enabled: false,
          domainVerification: { ...verification, status: 'pending', verifiedAt: null },
        }),
      );
      renderCard(lockedProps);

      expect(await screen.findByText('Pending verification')).toBeInTheDocument();
      expect(screen.getByText('_hydraos-sso.example.com')).toBeInTheDocument();
      expect(screen.getByText('hydraos-sso-verification=abc123')).toBeInTheDocument();
      expect(
        screen.getByText(/Publish this TXT record in the DNS zone of example\.com\. DNS changes/),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /verify/i })).not.toBeInTheDocument();
    });

    it('shows the verify control with the permission', async () => {
      useProviderQuery.mockReturnValue(
        mockQuery({
          ...provider,
          enabled: false,
          domainVerification: { ...verification, status: 'pending', verifiedAt: null },
        }),
      );
      renderCard({ organizationId: 'org-1', canConfigure: true, canManageIdentityProvider: true });

      expect(await screen.findByRole('button', { name: 'Verify domain' })).toBeEnabled();
      expect(screen.getByText(/in the DNS zone of example\.com, then select Verify\. DNS changes/)).toBeInTheDocument();
    });

    it('keeps the connection test and role sync usable without the permission', async () => {
      useProviderQuery.mockReturnValue(mockQuery({ ...provider, enabled: false }));
      renderCard(lockedProps);

      const connectionTest = await screen.findByTestId('sso-connection-test');
      expect(within(connectionTest).getByRole('button', { name: 'Test SSO Connection' })).toBeEnabled();
      const roleMappings = screen.getByTestId('sso-role-mappings');
      expect(within(roleMappings).getByRole('button', { name: /add mapping/i })).toBeEnabled();
    });

    it('shows the api message inline when a save is refused with 403', async () => {
      useProviderQuery.mockReturnValue(mockQuery(provider));
      const upsertMutateAsync = vi.fn().mockRejectedValue({
        status: 403,
        body: { message: 'You do not have permission to perform this action' },
      });
      useUpsertMutation.mockReturnValue({ mutateAsync: upsertMutateAsync, isPending: false });
      renderCard({ organizationId: 'org-1', canConfigure: true, canManageIdentityProvider: true });
      await screen.findByDisplayValue('https://idp.example.com');

      fireEvent.change(screen.getByLabelText('Issuer URL'), { target: { value: 'https://other-idp.example.com' } });
      fireEvent.click(screen.getByRole('button', { name: /save sso settings/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent('You do not have permission to perform this action');
      expect(screen.queryByText('SSO settings saved!')).not.toBeInTheDocument();
    });
  });
});
