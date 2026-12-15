import { describe, expect, it } from 'vitest';

import { getAllLeaves, getNavSectionForPathname } from '@repo/ui/lib/nav';
import { buildAppNav } from '../nav';

const supplierNav = buildAppNav({ isSupplier: true, docsUrl: '/docs' });

const Icon = () => null;

function visibleTitles(sections: ReturnType<typeof buildAppNav>, title: string): string[] {
  return sections.find((section) => section.title === title)?.items.map((leaf) => leaf.title) ?? [];
}

describe('buildAppNav', () => {
  it('orders the supplier sections and drops the ones no plugin filled', () => {
    expect(supplierNav.map((section) => section.title)).toEqual([
      'Operations',
      'Physical Infrastructure',
      'Networking',
      'My Rentals',
      'Support & Tools',
    ]);
  });

  it('shows a demand customer only rentals and support', () => {
    const titles = buildAppNav({ isSupplier: false, docsUrl: '/docs' }).map((section) => section.title);
    expect(titles).toEqual(['My Rentals', 'Support & Tools']);
  });

  it('links the plugins page for the operator audience only', () => {
    const operator = buildAppNav({ isSupplier: false, docsUrl: '/docs', isOperatorAudience: true });

    expect(visibleTitles(operator, 'Support & Tools')).toEqual(['Plugins', 'Documentation']);
    expect(visibleTitles(supplierNav, 'Support & Tools')).toEqual(['Documentation']);
  });

  it('keeps organization pages out of the sidebar', () => {
    expect(getAllLeaves(supplierNav).some((leaf) => leaf.url.startsWith('/organizations'))).toBe(false);
  });

  it('lists the operations pages', () => {
    expect(visibleTitles(supplierNav, 'Operations')).toEqual(['Servers', 'Test Runs']);
  });

  it('lists the physical infrastructure items', () => {
    expect(visibleTitles(supplierNav, 'Physical Infrastructure')).toEqual([
      'Zones',
      'Racks',
      'Switches',
      'Routers',
      'Patch Panels',
      'PDUs',
      'CDUs',
      'Rack Brushes',
      'Device Models',
      'Interfaces',
      'Cables',
      'Ports',
      'Tags',
    ]);
  });

  it('lists the networking items', () => {
    expect(visibleTitles(supplierNav, 'Networking')).toEqual(['IP Addressing', 'VLANs', 'BGP', 'Circuits']);
  });

  it('opens each grouped item on its first tab', () => {
    const grouped = supplierNav.flatMap((section) => section.items).filter((leaf) => leaf.tabs);
    expect(grouped.map((leaf) => leaf.title)).toEqual([
      'Zones',
      'Racks',
      'Device Models',
      'Cables',
      'Ports',
      'IP Addressing',
      'VLANs',
      'BGP',
      'Circuits',
    ]);
    for (const leaf of grouped) expect(leaf.url).toBe(leaf.tabs?.[0]?.url);
  });

  it('still reaches every page the sidebar listed before the regrouping', () => {
    const urls = new Set(getAllLeaves(supplierNav).map((leaf) => leaf.url));
    for (const url of [
      '/dcim/zones',
      '/dcim/zctrls',
      '/dcim/switches',
      '/dcim/routers',
      '/dcim/pdus',
      '/dcim/cdus',
      '/dcim/patch-panels',
      '/dcim/rack-brushes',
      '/device-models',
      '/dcim/racks',
      '/dcim/interfaces',
      '/dcim/cables',
      '/dcim/power-outlets',
      '/dcim/console-ports',
      '/tags',
      '/dcim/rack-roles',
      '/ipam/vrfs',
      '/ipam/prefixes',
      '/ipam/vlans',
      '/ipam/ip-addresses',
      '/ipam/asns',
      '/ipam/gateways',
      '/bgp/sessions',
      '/circuits/circuits',
    ]) {
      expect(urls.has(url), url).toBe(true);
    }
  });

  it('files the moved pages under their new item', () => {
    const sectionOf = (url: string) => getAllLeaves(supplierNav).find((leaf) => leaf.url === url)?.sectionTitle;
    expect(sectionOf('/dcim/zctrls')).toBe('Physical Infrastructure · Zones');
    expect(sectionOf('/dcim/rack-roles')).toBe('Physical Infrastructure · Racks');
    expect(sectionOf('/dcim/power-outlets')).toBe('Physical Infrastructure · Ports');
    expect(sectionOf('/ipam/vrfs')).toBe('Networking · IP Addressing');
    expect(sectionOf('/ipam/asns')).toBe('Networking · BGP');
  });

  it('keeps every tab page searchable under its item', () => {
    const consoleServerPorts = getAllLeaves(supplierNav).find((leaf) => leaf.url === '/dcim/console-server-ports');
    expect(consoleServerPorts?.sectionTitle).toBe('Physical Infrastructure · Ports');
  });

  it('lists rentals and documentation pages', () => {
    expect(visibleTitles(supplierNav, 'My Rentals')).toEqual(['Deployments', 'Servers Available']);
    expect(visibleTitles(supplierNav, 'Support & Tools')).toEqual(['Documentation']);
  });

  it('resolves detail pages and the cable trace to their section', () => {
    expect(getNavSectionForPathname(supplierNav, '/ipam/ip-addresses/abc')?.title).toBe('Networking');
    expect(getNavSectionForPathname(supplierNav, '/dcim/interfaces/abc')?.title).toBe('Physical Infrastructure');
    expect(getNavSectionForPathname(supplierNav, '/dcim/connections/power')?.title).toBe('Physical Infrastructure');
    expect(getNavSectionForPathname(supplierNav, '/dcim/connections/trace/interface/abc')?.title).toBe(
      'Physical Infrastructure',
    );
  });

  it('drops the nested and alias pages from the nav', () => {
    const allUrls = getAllLeaves(supplierNav).map((leaf) => leaf.url);
    expect(allUrls).not.toContain('/circuits/circuit-terminations');
    expect(allUrls).not.toContain('/bgp/prefix-list-rules');
    expect(allUrls).not.toContain('/dcim/datacenters');
  });
});

describe('buildAppNav with plugin sections', () => {
  it('slots plugin sections into their place in the section order', () => {
    const plugin = (title: string, url: string) => ({ title, icon: Icon, items: [{ title: url, url, icon: Icon }] });
    const merged = buildAppNav({
      isSupplier: true,
      docsUrl: '/docs',
      pluginSections: [plugin('Business', '/plugins/analytics'), plugin('Operations', '/plugins/device-monitoring')],
    });
    expect(merged.map((section) => section.title)).toEqual([
      'Operations',
      'Business',
      'Physical Infrastructure',
      'Networking',
      'My Rentals',
      'Support & Tools',
    ]);
    expect(merged[0]?.items.at(-1)?.url).toBe('/plugins/device-monitoring');
  });
});

describe('buildAppNav views', () => {
  const plugin = (title: string, url: string) => ({ title, icon: Icon, items: [{ title: url, url, icon: Icon }] });

  it('gives the operator view the plugin sections and no host section', () => {
    const operator = buildAppNav({
      isSupplier: true,
      docsUrl: '/docs',
      view: 'operator',
      pluginSections: [plugin('Fleet', '/plugins/operator-hub/fleet')],
    });
    expect(operator.map((section) => section.title)).toEqual(['Fleet']);
  });

  it('does not merge an operator section into a host section of the same title', () => {
    const operator = buildAppNav({
      isSupplier: true,
      docsUrl: '/docs',
      view: 'operator',
      pluginSections: [plugin('Networking', '/plugins/operator-hub/networking')],
    });
    expect(operator.map((section) => section.title)).toEqual(['Networking']);
    expect(operator[0]?.items.map((leaf) => leaf.url)).toEqual(['/plugins/operator-hub/networking']);
  });
});
