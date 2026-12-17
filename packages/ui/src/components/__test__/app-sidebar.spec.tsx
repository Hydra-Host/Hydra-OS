import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let pathname = '/ipam/vrfs';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useLocation: ({ select }: { select?: (location: { pathname: string }) => unknown } = {}) =>
    select ? select({ pathname }) : { pathname },
}));

vi.mock('../logos/animated-sidebar-logo', () => ({
  AnimatedSidebarLogo: () => <div data-testid="logo" />,
}));

import { configureUiBrand, resetUiBrandForTests } from '../../lib/brand';
import type { NavSection } from '../../lib/nav';
import { AppSidebar } from '../app-sidebar';
import { SidebarProvider } from '../sidebar';

const Icon = () => null;

const sections: NavSection[] = [
  {
    title: 'Infrastructure',
    icon: Icon,
    items: [
      { title: 'Zones', url: '/dcim/zones', icon: Icon },
      { title: 'Zone Controllers', url: '/dcim/zctrls', icon: Icon },
      { title: 'VRFs', url: '/ipam/vrfs', icon: Icon },
      {
        title: 'Ports',
        url: '/dcim/console-ports',
        icon: Icon,
        tabs: [
          { title: 'Console Ports', url: '/dcim/console-ports' },
          { title: 'Power Ports', url: '/dcim/power-ports' },
        ],
      },
    ],
  },
  { title: 'Help', icon: Icon, items: [{ title: 'Docs', url: 'https://docs.example', icon: Icon, external: true }] },
  {
    title: 'Catalog',
    icon: Icon,
    items: [
      { title: 'Servers', url: '/servers', icon: Icon },
      { title: 'Racks', url: '/racks', icon: Icon },
    ],
  },
];

function renderSidebar(banner?: React.ReactNode) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
  return render(
    <SidebarProvider>
      <AppSidebar
        sections={sections}
        dashboard={{ title: 'Dashboard', url: '/dashboard', icon: Icon }}
        pinnedStorageKey="web:pinned-leaves"
        recentStorageKey="web:recent-leaves"
        banner={banner}
      />
    </SidebarProvider>,
  );
}

describe('AppSidebar', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    resetUiBrandForTests();
  });

  it('renders the default wordmark in the modern logo slot when no brand is configured', () => {
    const { container } = renderSidebar();
    expect(container.querySelector('[data-slot="nav-logo-modern"]')).toHaveAttribute('viewBox', '0 0 1662 352');
  });

  it('renders the configured brand logo in the modern logo slot', () => {
    configureUiBrand({ Logo: (props) => <svg data-testid="brand-logo" {...props} /> });
    renderSidebar();
    expect(screen.getByTestId('brand-logo')).toHaveAttribute('data-slot', 'nav-logo-modern');
  });

  it('renders the banner in its own row right under the logo block', () => {
    const { container } = renderSidebar(<span>Heads up</span>);
    const logo = container.querySelector('[data-slot="sidebar-logo"]');
    const banner = container.querySelector('[data-slot="sidebar-banner"]');
    expect(logo?.nextElementSibling).toBe(banner);
    expect(banner).toHaveTextContent('Heads up');
  });

  it('renders no banner row without a banner', () => {
    const { container } = renderSidebar();
    expect(container.querySelector('[data-slot="sidebar-logo"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="sidebar-banner"]')).toBeNull();
  });

  it('opens only the accordion that owns the current route and marks the leaf active', () => {
    pathname = '/ipam/vrfs';
    renderSidebar();
    expect(screen.getByRole('button', { name: 'Infrastructure' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Help' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('link', { name: 'VRFs' })).toHaveAttribute('aria-current', 'page');
  });

  it('toggles an accordion on click', () => {
    pathname = '/ipam/vrfs';
    renderSidebar();
    const header = screen.getByRole('button', { name: 'Help' });
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
  });

  it('renders the dashboard link above the accordions', () => {
    pathname = '/ipam/vrfs';
    renderSidebar();
    expect(screen.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', '/dashboard');
  });

  it('lists pinned leaves under the Favorites pinned tab', () => {
    pathname = '/dcim/zones';
    window.localStorage.setItem('web:pinned-leaves', JSON.stringify(['/dcim/zctrls']));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Favorites' }));
    expect(screen.getAllByRole('link', { name: 'Zone Controllers' })).toHaveLength(2);
  });

  it('lists visited leaves under the Favorites recent tab', () => {
    pathname = '/dcim/zones';
    window.localStorage.setItem('web:recent-leaves', JSON.stringify(['/ipam/vrfs']));
    renderSidebar();
    fireEvent.click(screen.getByRole('button', { name: 'Favorites' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Recent' }));
    const recent = screen.getByRole('tabpanel');
    expect(
      within(recent)
        .getAllByRole('link')
        .map((l) => l.textContent),
    ).toEqual(['Zones', 'VRFs']);
  });

  it('lists section leaves directly under the accordion', () => {
    pathname = '/racks';
    renderSidebar();
    expect(screen.getByRole('button', { name: 'Catalog' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('link', { name: 'Servers' })).toHaveAttribute('href', '/servers');
  });

  it('keeps a tabbed leaf active on every tab page without listing the tabs', () => {
    pathname = '/dcim/power-ports/abc';
    renderSidebar();
    expect(screen.getByRole('link', { name: 'Ports' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('link', { name: 'Power Ports' })).not.toBeInTheDocument();
  });
});
