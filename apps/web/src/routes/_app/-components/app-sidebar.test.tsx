import { render, screen } from '@testing-library/react';
import { LayoutDashboard } from 'lucide-react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSidebarProps } from '@repo/ui/components/app-sidebar';

import { AppSidebar } from './app-sidebar';

const sharedProps = vi.hoisted((): { current: AppSidebarProps | undefined } => ({ current: undefined }));

vi.mock('@repo/ui/components/app-sidebar', () => ({
  AppSidebar: (props: AppSidebarProps) => {
    sharedProps.current = props;
    return null;
  },
  DefaultLeafLink: () => null,
}));

const dashboard = { title: 'Dashboard', url: '/dashboard', icon: LayoutDashboard };

describe('AppSidebar', () => {
  beforeEach(() => {
    sharedProps.current = undefined;
  });

  it('passes the host dashboard link in the tenant view', () => {
    render(<AppSidebar sections={[]} dashboard={dashboard} view="tenant" operatorViewActive={false} />);

    expect(sharedProps.current?.dashboard).toBe(dashboard);
  });

  it('leaves the host dashboard link out of the operator view', () => {
    render(<AppSidebar sections={[]} dashboard={dashboard} view="operator" operatorViewActive />);

    expect(sharedProps.current?.dashboard).toBeUndefined();
  });

  it('renders the operator banner in the operator view of a viewer with an operator view', () => {
    render(<AppSidebar sections={[]} dashboard={dashboard} view="operator" operatorViewActive />);

    render(<>{sharedProps.current?.banner}</>);
    expect(screen.getByRole('group', { name: 'Operator view' })).toHaveTextContent('Operatorstaff view');
  });

  it('passes no banner in the tenant view', () => {
    render(<AppSidebar sections={[]} dashboard={dashboard} view="tenant" operatorViewActive={false} />);

    expect(sharedProps.current?.banner).toBeUndefined();
  });

  it('passes no banner when the viewer has no operator view, whatever the stored view', () => {
    render(<AppSidebar sections={[]} dashboard={dashboard} view="operator" operatorViewActive={false} />);

    expect(sharedProps.current?.banner).toBeUndefined();
  });
});
