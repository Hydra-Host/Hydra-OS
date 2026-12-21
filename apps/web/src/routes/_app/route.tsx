import { createFileRoute, Link, Navigate, Outlet, useLocation, useMatches, useNavigate } from '@tanstack/react-router';
import { BadgeCheck, Check, LayoutDashboard, Loader2, LogOut, Palette, Plus, Settings2 } from 'lucide-react';
import * as React from 'react';
import { useState } from 'react';

import { useSession } from '@repo/auth/client';
import { GlobalZonePicker } from '@repo/domain-ui/components/global-zone';
import { ApiMonitorContext, BottomBar, useApiMonitorProvider } from '@repo/ui/bottom-bar';
import { Avatar, AvatarFallback } from '@repo/ui/components/avatar';
import { Badge } from '@repo/ui/components/badge';
import { BreadcrumbTypewriter } from '@repo/ui/components/breadcrumb-typewriter';
import { Button } from '@repo/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@repo/ui/components/dropdown-menu';
import { PageDescription } from '@repo/ui/components/page-description';
import { SidebarInset, SidebarProvider, SidebarTrigger } from '@repo/ui/components/sidebar';
import { getAllLeaves, getNavSectionForPathname, type NavSection } from '@repo/ui/lib/nav';
import { ThemeSelector } from '@repo/ui/theme-selector';
import { NotificationsBell } from '~/components/notifications-bell';
import { buildAppNav } from '~/lib/nav';
import { AppSidebar } from './-components/app-sidebar';
import { NavViewSwitch } from './-components/nav-view-switch';
import { OrganizationMenuItems } from './-components/organization-menu-items';

import { useDocumentTitlePrefix } from '@repo/ui/hooks/use-document-title';
import { useNavigationShortcuts } from '@repo/ui/hooks/use-navigation-shortcuts';
import { AppSearch, AppSearchProvider, AppSearchTrigger } from '~/components/app-search';
import { GlobalZoneScope } from '~/components/global-zone-scope';
import { NotFound } from '~/components/not-found';
import { RouteError } from '~/components/route-error';
import { SsoSessionRequiredNotice, useSsoSessionRefused } from '~/components/sso-session-required-notice';
import { ORGANIZATIONS_QUERY } from '~/hooks/organizations-query';
import { useActiveOrganizationId } from '~/hooks/use-active-organization-id';
import { useNavView } from '~/hooks/use-nav-view';
import { usePermissions } from '~/hooks/use-permissions';
import { useRequiresTwoFactorSetup } from '~/hooks/use-requires-two-factor-setup';
import { useSignOutToLogin } from '~/hooks/use-sign-out-to-login';
import { useViewerAudienceFacts } from '~/hooks/use-viewer-audience-facts';
import { tsr } from '~/lib/api';
import { isLocalSimulationEnabled } from '~/lib/env';
import { getLandingRoute } from '~/lib/landing-route';
import { NAV_VIEW_LABELS } from '~/lib/nav-view';
import { getDocsUrl } from '~/lib/runtime-config';
import { sanitizeRedirect } from '~/lib/safe-redirect';
import { PluginSlot, publicRedirectFromPluginAppMount, usePluginRegistry } from '~/plugin-host';
import { buildPluginSections, resolvePluginNav } from '~/plugin-host/build-plugin-sections';
import { useLocationReplace } from '~/plugin-host/use-location-replace';

const OPERATOR_TITLE_PREFIX = `${NAV_VIEW_LABELS.operator} · `;

export const Route = createFileRoute('/_app')({
  component: AppLayout,
  errorComponent: RouteError,
  notFoundComponent: NotFound,
});

function AppLayout() {
  const { data: session, isPending: sessionPending } = useSession();
  const twoFactorSetupGate = useRequiresTwoFactorSetup(session, import.meta.env.DEV || isLocalSimulationEnabled());
  const activeOrgId = useActiveOrganizationId();
  const location = useLocation();
  const pluginRegistry = usePluginRegistry();

  const { data: organizations, isPending: organizationsPending } = tsr.listOrganizations.useQuery(ORGANIZATIONS_QUERY);

  const apiMonitor = useApiMonitorProvider();

  const publicPluginHref = publicRedirectFromPluginAppMount(
    location.pathname,
    location.searchStr,
    pluginRegistry.publicRoutes,
    pluginRegistry.routes,
  );
  useLocationReplace(publicPluginHref);
  if (publicPluginHref) {
    return (
      <div className="flex min-h-svh flex-col items-center justify-center">
        <Loader2 className="text-muted-foreground h-8 w-8 animate-spin" />
      </div>
    );
  }

  if (sessionPending) {
    return (
      <div className="flex min-h-svh flex-col items-center justify-center">
        <Loader2 className="text-muted-foreground h-8 w-8 animate-spin" />
      </div>
    );
  }

  // This layout stays mounted while its own redirect to /auth is pending; a second Navigate would drop the target.
  if (location.pathname.startsWith('/auth')) return null;

  if (!session || !session.user) {
    const redirect = sanitizeRedirect(location.pathname);
    return <Navigate to="/auth/login" search={redirect ? { redirect } : {}} />;
  }

  if (twoFactorSetupGate.isPending) {
    return (
      <div className="flex min-h-svh flex-col items-center justify-center">
        <Loader2 className="text-muted-foreground h-8 w-8 animate-spin" />
      </div>
    );
  }

  if (twoFactorSetupGate.requiresSetup) {
    const redirect = sanitizeRedirect(location.pathname);
    return <Navigate to="/auth/setup-two-factor" search={redirect ? { redirect } : {}} />;
  }

  if (organizationsPending) {
    return (
      <div className="flex min-h-svh flex-col items-center justify-center">
        <Loader2 className="text-muted-foreground h-8 w-8 animate-spin" />
      </div>
    );
  }

  if (organizations && (organizations.body.data.length === 0 || !activeOrgId)) {
    const redirect = sanitizeRedirect(location.pathname);
    return <Navigate to="/onboarding/organization" search={redirect ? { redirect } : {}} />;
  }

  const shell = <AppShellContent session={session} location={location} activeOrgId={activeOrgId} />;
  return (
    <ApiMonitorContext.Provider value={apiMonitor}>
      {activeOrgId ? <GlobalZoneScope organizationId={activeOrgId}>{shell}</GlobalZoneScope> : shell}
    </ApiMonitorContext.Provider>
  );
}

interface AppShellContentProps {
  session: NonNullable<ReturnType<typeof useSession>['data']>;
  location: ReturnType<typeof useLocation>;
  activeOrgId: string | undefined;
}

function AppShellContent({ session, location, activeOrgId }: AppShellContentProps) {
  const navigate = useNavigate();
  const queryClient = tsr.useQueryClient();
  const { refetch: refetchSession } = useSession();

  useNavigationShortcuts();

  const { data: organizations } = tsr.listOrganizations.useQuery(ORGANIZATIONS_QUERY);

  const { data: invitations } = tsr.listMyInvitations.useQuery({
    queryKey: ['my-invitations'],
    queryData: { query: { pageSize: 100 } },
  });

  const { mutateAsync: acceptInvitationMutation } = tsr.acceptMyInvitation.useMutation();
  const { mutateAsync: setActiveOrgMutation } = tsr.setActiveOrganization.useMutation();
  const { mutateAsync: rejectInvitationMutation } = tsr.rejectMyInvitation.useMutation({
    meta: { successMessage: 'Invitation declined' },
  });

  const [isSwitchingOrg, setIsSwitchingOrg] = useState(false);
  const [acceptingInvitationId, setAcceptingInvitationId] = useState<string | null>(null);
  const [rejectingInvitationId, setRejectingInvitationId] = useState<string | null>(null);

  const user = session.user as { id: string; name: string; email: string; firstName?: string; lastName?: string };
  const firstName = user.firstName || user.name?.split(' ')[0] || '';
  const lastName = user.lastName || user.name?.split(' ')[1] || '';

  const orgs = organizations?.body?.data;
  React.useEffect(() => {
    if (!activeOrgId && orgs && orgs.length > 0) {
      setActiveOrgMutation({ params: { id: orgs[0].id }, body: {} })
        .then(() => refetchSession())
        .catch((err) => console.error('Failed to auto-select organization:', err));
    }
  }, [activeOrgId, orgs]); // eslint-disable-line react-hooks/exhaustive-deps

  const activeOrg = orgs?.find((o) => o.id === activeOrgId);
  const tenantType = activeOrg?.tenantType || 'DemandCustomer';
  const isSupplier = tenantType === 'SupplyCustomer';

  const handleOrgChange = async (orgId: string) => {
    if (orgId === activeOrgId) return;
    try {
      setIsSwitchingOrg(true);
      await setActiveOrgMutation({ params: { id: orgId }, body: {} });
      void refetchSession();
      queryClient.clear();
      const switchedOrg = organizations?.body?.data?.find((o) => o.id === orgId);
      navigate({ to: getLandingRoute(switchedOrg?.tenantType) });
    } catch (err) {
      console.error('Failed to switch organization:', err);
    } finally {
      setIsSwitchingOrg(false);
    }
  };

  const pendingInvitations = invitations?.status === 200 ? invitations.body.data : [];

  const handleAcceptInvitation = async (invitation: (typeof pendingInvitations)[0]) => {
    try {
      setAcceptingInvitationId(invitation.id);
      await acceptInvitationMutation({
        params: { invitationId: invitation.id },
        body: {},
      });
      await setActiveOrgMutation({ params: { id: invitation.organizationId }, body: {} });
      void refetchSession();
      queryClient.clear();
      navigate({ to: getLandingRoute() });
    } catch (err) {
      console.error('Failed to accept invitation:', err);
    } finally {
      setAcceptingInvitationId(null);
    }
  };

  const handleRejectInvitation = async (invitation: (typeof pendingInvitations)[0]) => {
    setRejectingInvitationId(invitation.id);
    try {
      await rejectInvitationMutation({
        params: { invitationId: invitation.id },
        body: {},
      });
      void queryClient.invalidateQueries({ queryKey: ['my-invitations'] });
    } finally {
      setRejectingInvitationId(null);
    }
  };

  const signOutToLogin = useSignOutToLogin();
  const handleLogout = () => signOutToLogin();
  const sessionRefused = useSsoSessionRefused();

  const pluginRegistry = usePluginRegistry();
  const { can, isLoading: isLoadingPermissions } = usePermissions();
  const sidebarNavEntries = pluginRegistry.slots.get('sidebar-nav') ?? [];
  const { isOperatorAudience, isPending: isAudiencePending } = useViewerAudienceFacts();
  const operatorNav = resolvePluginNav(sidebarNavEntries, can, isLoadingPermissions, isOperatorAudience);
  const navViewAvailable = operatorNav.available;
  const { view: navView, setView: setNavView } = useNavView(
    navViewAvailable,
    isAudiencePending || (isOperatorAudience && isLoadingPermissions),
  );
  const operatorViewActive = navViewAvailable && navView === 'operator';
  useDocumentTitlePrefix(operatorViewActive ? OPERATOR_TITLE_PREFIX : '');
  const pluginSections =
    navView === 'operator'
      ? operatorNav.operatorSections
      : buildPluginSections(sidebarNavEntries, can, isLoadingPermissions, navView);
  const sections = buildAppNav({
    isSupplier,
    docsUrl: getDocsUrl(),
    pluginSections,
    view: navView,
    isOperatorAudience,
  });

  return (
    <SidebarProvider
      className="flex h-screen overflow-hidden"
      data-nav-view={operatorViewActive ? 'operator' : 'tenant'}
    >
      <AppSearchProvider>
        <AppSidebar
          sections={sections}
          dashboard={{ title: 'Dashboard', url: '/dashboard', icon: LayoutDashboard }}
          view={navView}
          operatorViewActive={operatorViewActive}
        />

        <SidebarInset className="bg-bg-primary relative flex min-w-0 flex-col">
          {isSwitchingOrg && (
            <div className="bg-background/80 absolute inset-0 z-50 flex items-center justify-center backdrop-blur-sm">
              <div className="flex flex-col items-center gap-3">
                <Loader2 className="text-muted-foreground h-8 w-8 animate-spin" />
                <span className="text-muted-foreground text-sm">Switching organization...</span>
              </div>
            </div>
          )}
          <header className="border-sidebar-border bg-bg-primary flex h-16 w-full shrink-0 items-center gap-3 border-b px-4">
            <SidebarTrigger />
            <div className="min-w-0 flex-1">
              <AppBreadcrumbs sections={sections} />
            </div>
            <div className="flex items-center gap-1">
              {navViewAvailable && <NavViewSwitch view={navView} onChange={setNavView} />}
              {activeOrgId !== undefined && (
                <PluginSlot name="app-header-actions" view={navView} organizationId={activeOrgId} />
              )}
              <NotificationsBell organizationId={activeOrgId} />
              <ThemeSelector />
            </div>
            {activeOrgId ? <GlobalZonePicker /> : null}
            <div className="hidden lg:block">
              <AppSearchTrigger />
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Organization and account menu"
                  className="border-border-dim text-text-dim hover:text-text-primary hover:bg-accent/10 relative flex h-9 min-w-0 items-center gap-2.5 rounded-md border px-2.5 font-mono text-sm font-medium transition-colors"
                >
                  <span className="hidden max-w-36 truncate sm:inline lg:max-w-56">
                    {activeOrg?.name || 'No Organization'}
                    {activeOrg?.role ? ` · ${activeOrg.role}` : ''}
                  </span>
                  <span className="bg-sidebar-section-bg text-accent inline-flex h-6 items-center rounded-sm px-1.5 font-mono text-xs font-bold">
                    {firstName?.[0]?.toUpperCase() || 'U'}
                    {lastName?.[0]?.toUpperCase() || 'U'}
                  </span>
                  {pendingInvitations.length > 0 && (
                    <span className="absolute -top-1 -right-1 flex h-4 w-4 items-center justify-center rounded-full bg-red-600 text-[9px] font-bold text-white">
                      {pendingInvitations.length}
                    </span>
                  )}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent className="w-72" align="end" sideOffset={8}>
                <DropdownMenuLabel className="p-0 font-normal">
                  <div className="flex items-center gap-2 px-1 py-1.5 text-left text-sm">
                    <Avatar className="h-8 w-8">
                      <AvatarFallback>
                        {firstName?.[0]?.toUpperCase() || 'U'}
                        {lastName?.[0]?.toUpperCase() || 'U'}
                      </AvatarFallback>
                    </Avatar>
                    <div className="grid flex-1 text-left text-sm leading-tight">
                      <span className="truncate font-medium">
                        {firstName} {lastName}
                      </span>
                      <span className="truncate text-xs">{user.email || ''}</span>
                    </div>
                  </div>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className="text-muted-foreground text-xs">Organizations</DropdownMenuLabel>
                <OrganizationMenuItems
                  organizations={organizations?.body?.data ?? []}
                  activeOrgId={activeOrgId}
                  disabled={isSwitchingOrg}
                  onSelect={handleOrgChange}
                />
                <DropdownMenuSeparator />
                <DropdownMenuItem asChild className="gap-2 p-2">
                  <Link to="/onboarding/organization" search={{ create: true }}>
                    <div className="flex size-6 items-center justify-center rounded-md border bg-transparent">
                      <Plus className="size-4" />
                    </div>
                    <div className="text-muted-foreground font-medium">Create Organization</div>
                  </Link>
                </DropdownMenuItem>
                {pendingInvitations.length > 0 && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-muted-foreground flex items-center gap-2 text-xs">
                      Pending Invitations
                      <Badge variant="secondary" className="px-1 py-0 text-xs">
                        {pendingInvitations.length}
                      </Badge>
                    </DropdownMenuLabel>
                    {pendingInvitations.map((invitation) => {
                      const isBusy = acceptingInvitationId !== null || rejectingInvitationId !== null;
                      return (
                        <div key={invitation.id} className="px-2 py-1">
                          <div className="bg-muted/20 rounded-lg border p-2">
                            <div className="text-muted-foreground mb-2 text-xs">
                              You&apos;ve been invited to join{' '}
                              <span className="font-medium">{invitation.organizationName}</span>
                              {' as '}
                              <span className="capitalize">{invitation.role}</span>
                            </div>
                            <div className="flex gap-2">
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-6 flex-1 text-xs"
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  handleRejectInvitation(invitation);
                                }}
                                disabled={isBusy}
                              >
                                {rejectingInvitationId === invitation.id ? (
                                  <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                                ) : null}
                                Decline
                              </Button>
                              <Button
                                size="sm"
                                className="h-6 flex-1 text-xs"
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  handleAcceptInvitation(invitation);
                                }}
                                disabled={isBusy}
                              >
                                {acceptingInvitationId === invitation.id ? (
                                  <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                                ) : (
                                  <Check className="mr-1 h-3 w-3" />
                                )}
                                Accept
                              </Button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem className="gap-2 p-2" asChild>
                  <Link to="/account/profile">
                    <BadgeCheck className="size-4" />
                    Account Settings
                  </Link>
                </DropdownMenuItem>
                {activeOrg && (
                  <DropdownMenuItem className="gap-2 p-2" asChild>
                    <Link to="/organizations">
                      <Settings2 className="size-4" />
                      Organization Settings
                    </Link>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem className="gap-2 p-2" asChild>
                  <Link to="/account/theme">
                    <Palette className="size-4" />
                    Theme
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuItem className="gap-2 p-2" onClick={handleLogout}>
                  <LogOut className="size-4" />
                  Log out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </header>
          {/* the notice fills this region only, so the header with the organization menu stays in reach */}
          <div className="relative min-w-0 flex-1 overflow-hidden">
            <SsoSessionRequiredNotice email={user.email} />
            <div className="h-full overflow-y-auto px-4 pt-4 pb-14" inert={sessionRefused}>
              {activeOrgId !== undefined && (
                <PluginSlot name="app-banner" pathname={location.pathname} organizationId={activeOrgId} />
              )}
              <PageDescription />
              <Outlet />
            </div>
          </div>
        </SidebarInset>

        <AppSearch leaves={getAllLeaves(sections)} />

        <BottomBar />
      </AppSearchProvider>
    </SidebarProvider>
  );
}

function nonNavSectionLabel(pathname: string): string | null {
  if (pathname.startsWith('/admin/')) return 'Admin';
  if (pathname.startsWith('/rentals/')) return 'My Rentals';
  return null;
}

function AppBreadcrumbs({ sections }: { sections: NavSection[] }) {
  const matches = useMatches();
  const location = useLocation();

  const crumbs = matches.flatMap((match) => {
    const breadcrumb = match.staticData?.breadcrumb;
    if (!breadcrumb) return [];
    const loaderData = match.status === 'notFound' ? undefined : match.loaderData;
    const value = typeof breadcrumb === 'function' ? breadcrumb(loaderData) : breadcrumb;
    const items = typeof value === 'string' ? [{ label: value, path: match.pathname }] : value;
    return items.map((item, index) => ({ id: `${match.id}:${index}`, ...item }));
  });

  const section = getNavSectionForPathname(sections, location.pathname)?.title ?? nonNavSectionLabel(location.pathname);
  const sectionCrumbs = section ? [{ id: '__section', label: section, muted: true }] : [];

  return <BreadcrumbTypewriter crumbs={[...sectionCrumbs, ...crumbs]} />;
}
