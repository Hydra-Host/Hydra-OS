import { usePluginPermissions } from '@hydrahost/plugin-sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const usePermissions = vi.hoisted(() => vi.fn());

vi.mock('@repo/auth/client', () => ({ useSession: () => ({ data: null }) }));
vi.mock('~/hooks/use-active-organization-id', () => ({ useActiveOrganizationId: () => undefined }));
vi.mock('~/hooks/use-permissions', () => ({ usePermissions }));
vi.mock('@hydrahost/plugins-config/frontend', () => ({ default: [] }));
vi.mock('../registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../registry')>()),
  loadPluginRegistry: async () => ({ slots: new Map(), routes: new Map(), publicRoutes: [] }),
}));

const { PluginRegistryProvider } = await import('../plugin-registry-provider');

function ApproveGate() {
  const { can, gate, isLoading } = usePluginPermissions();
  const approve = gate('admin.bid-ask', 'approve');
  return (
    <div>
      update:{String(can('admin.bid-ask', 'update'))} approve:{String(approve.visible)}/{String(approve.disabled)}{' '}
      loading:{String(isLoading)}
    </div>
  );
}

describe('PluginRegistryProvider permissions', () => {
  it('serves the permissions of the host to usePluginPermissions', async () => {
    usePermissions.mockReturnValue({
      can: (_resource: string, action: string) => action === 'update',
      gate: (_resource: string, action: string) => ({ visible: action === 'update', disabled: false }),
      isLoading: false,
    });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <PluginRegistryProvider isCorePath={() => false}>
          <ApproveGate />
        </PluginRegistryProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('update:true approve:false/false loading:false')).toBeInTheDocument();
  });

  it('does not read the permissions of the host for a page that does not ask', async () => {
    usePermissions.mockClear();

    render(
      <QueryClientProvider client={new QueryClient()}>
        <PluginRegistryProvider isCorePath={() => false}>
          <div>public page</div>
        </PluginRegistryProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('public page')).toBeInTheDocument();
    expect(usePermissions).not.toHaveBeenCalled();
  });

  it('denies each permission outside a host provider', () => {
    render(<ApproveGate />);

    expect(screen.getByText('update:false approve:false/true loading:false')).toBeInTheDocument();
  });
});
