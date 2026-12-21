import type { NavTab } from '@repo/ui/lib/nav';

export const ZONE_GROUP_TABS: NavTab[] = [
  { title: 'Zones', url: '/dcim/zones' },
  { title: 'Regions', url: '/dcim/regions' },
  { title: 'Facilities', url: '/dcim/facilities' },
  { title: 'Zone Controllers', url: '/dcim/zctrls' },
];

export const RACK_GROUP_TABS: NavTab[] = [
  { title: 'Racks', url: '/dcim/racks' },
  { title: 'Rack Roles', url: '/dcim/rack-roles' },
];

export const DEVICE_MODEL_GROUP_TABS: NavTab[] = [
  { title: 'Device Models', url: '/device-models' },
  { title: 'Manufacturers', url: '/manufacturers' },
];

export const CABLE_GROUP_TABS: NavTab[] = [
  { title: 'Cables', url: '/dcim/cables' },
  { title: 'Interface Connections', url: '/dcim/connections/interfaces' },
  { title: 'Console Connections', url: '/dcim/connections/console' },
  { title: 'Power Connections', url: '/dcim/connections/power' },
];

export const PORT_GROUP_TABS: NavTab[] = [
  { title: 'Console Ports', url: '/dcim/console-ports' },
  { title: 'Console Server Ports', url: '/dcim/console-server-ports' },
  { title: 'Power Ports', url: '/dcim/power-ports' },
  { title: 'Front Ports', url: '/dcim/front-ports' },
  { title: 'Rear Ports', url: '/dcim/rear-ports' },
  { title: 'Power Outlets', url: '/dcim/power-outlets' },
];

export const ADDRESSING_GROUP_TABS: NavTab[] = [
  { title: 'Prefixes', url: '/ipam/prefixes' },
  { title: 'IP Addresses', url: '/ipam/ip-addresses' },
  { title: 'IP Ranges', url: '/ipam/ip-ranges' },
  { title: 'VRFs', url: '/ipam/vrfs' },
  { title: 'Gateways', url: '/ipam/gateways' },
  { title: 'Roles', url: '/ipam/roles' },
];

export const VLAN_GROUP_TABS: NavTab[] = [
  { title: 'VLANs', url: '/ipam/vlans' },
  { title: 'VLAN Groups', url: '/ipam/vlan-groups' },
];

export const BGP_GROUP_TABS: NavTab[] = [
  { title: 'Sessions', url: '/bgp/sessions' },
  { title: 'Peer Groups', url: '/bgp/peer-groups' },
  { title: 'Prefix Lists', url: '/bgp/prefix-lists' },
  { title: 'Prefix List Rules', url: '/bgp/prefix-list-rules' },
  { title: 'ASNs', url: '/ipam/asns' },
];

export const CIRCUIT_GROUP_TABS: NavTab[] = [
  { title: 'Circuits', url: '/circuits/circuits' },
  { title: 'Providers', url: '/circuits/providers' },
  { title: 'Provider Networks', url: '/circuits/provider-networks' },
  { title: 'Circuit Types', url: '/circuits/circuit-types' },
  { title: 'Terminations', url: '/circuits/circuit-terminations' },
];
