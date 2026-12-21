import { createEntityFact } from '@repo/ui/components/header-fact';
import { createEntityChip, type EntityKindDef } from '@repo/ui/components/link-chip';
import { linkOptions, type LinkOptions } from '@tanstack/react-router';
import {
  ArrowLeftRight,
  Bookmark,
  BookmarkCheck,
  Boxes,
  Briefcase,
  Building,
  Building2,
  Cable,
  CircleDot,
  Cpu,
  Earth,
  EthernetPort,
  Factory,
  Globe,
  HardDrive,
  Hotel,
  Laptop,
  Layers,
  Layers3,
  List,
  ListOrdered,
  MapPin,
  Network,
  Paintbrush,
  PanelBottom,
  PanelTop,
  Plug,
  PlugZap,
  RectangleEllipsis,
  Route,
  Router,
  Rows3,
  Ruler,
  Shapes,
  Snowflake,
  Spline,
  SquareTerminal,
  Tag,
  Terminal,
  Users,
  Warehouse,
  Waypoints,
  Zap,
  type LucideIcon,
} from 'lucide-react';

// `route: null` = no detail page for this kind; the chip renders without a link.
const KINDS = {
  zone: { icon: Warehouse, route: (id: string) => linkOptions({ to: '/dcim/zones/$zoneId', params: { zoneId: id } }) },
  rack: { icon: Rows3, route: (id: string) => linkOptions({ to: '/dcim/racks/$rackId', params: { rackId: id } }) },
  rackRole: {
    icon: BookmarkCheck,
    route: (id: string) => linkOptions({ to: '/dcim/rack-roles/$roleId', params: { roleId: id } }),
  },
  server: {
    icon: Laptop,
    route: (id: string) => linkOptions({ to: '/dcim/servers/$deviceId', params: { deviceId: id } }),
  },
  switch: {
    icon: Network,
    route: (id: string) => linkOptions({ to: '/dcim/switches/$deviceId', params: { deviceId: id } }),
  },
  router: {
    icon: Route,
    route: (id: string) => linkOptions({ to: '/dcim/routers/$deviceId', params: { deviceId: id } }),
  },
  pdu: { icon: Zap, route: (id: string) => linkOptions({ to: '/dcim/pdus/$deviceId', params: { deviceId: id } }) },
  cdu: {
    icon: Snowflake,
    route: (id: string) => linkOptions({ to: '/dcim/cdus/$deviceId', params: { deviceId: id } }),
  },
  patchPanel: {
    icon: RectangleEllipsis,
    route: (id: string) => linkOptions({ to: '/dcim/patch-panels/$deviceId', params: { deviceId: id } }),
  },
  rackBrush: {
    icon: Paintbrush,
    route: (id: string) => linkOptions({ to: '/dcim/rack-brushes/$deviceId', params: { deviceId: id } }),
  },
  // Key stays `bridge`: it is the chip kind the stored Bridge device role maps to.
  bridge: {
    icon: Router,
    route: (id: string) => linkOptions({ to: '/dcim/zctrls/$zctrlId', params: { zctrlId: id } }),
  },
  // Role-less devices only: every role has its own page (there is no generic device page).
  device: { icon: HardDrive, route: null },
  deviceModel: {
    icon: Cpu,
    route: (id: string) => linkOptions({ to: '/device-models/$modelId', params: { modelId: id } }),
  },
  manufacturer: {
    icon: Factory,
    route: (id: string) => linkOptions({ to: '/manufacturers/$manufacturerId', params: { manufacturerId: id } }),
  },
  interface: {
    icon: EthernetPort,
    route: (id: string) => linkOptions({ to: '/dcim/interfaces/$interfaceId', params: { interfaceId: id } }),
  },
  consolePort: {
    icon: Terminal,
    route: (id: string) => linkOptions({ to: '/dcim/console-ports/$portId', params: { portId: id } }),
  },
  consoleServerPort: {
    icon: SquareTerminal,
    route: (id: string) => linkOptions({ to: '/dcim/console-server-ports/$portId', params: { portId: id } }),
  },
  powerPort: {
    icon: Plug,
    route: (id: string) => linkOptions({ to: '/dcim/power-ports/$portId', params: { portId: id } }),
  },
  powerOutlet: {
    icon: PlugZap,
    route: (id: string) => linkOptions({ to: '/dcim/power-outlets/$outletId', params: { outletId: id } }),
  },
  frontPort: {
    icon: PanelTop,
    route: (id: string) => linkOptions({ to: '/dcim/front-ports/$portId', params: { portId: id } }),
  },
  rearPort: {
    icon: PanelBottom,
    route: (id: string) => linkOptions({ to: '/dcim/rear-ports/$portId', params: { portId: id } }),
  },
  cable: { icon: Cable, route: (id: string) => linkOptions({ to: '/dcim/cables/$cableId', params: { cableId: id } }) },
  ipAddress: {
    icon: MapPin,
    route: (id: string) => linkOptions({ to: '/ipam/ip-addresses/$ipAddressId', params: { ipAddressId: id } }),
  },
  prefix: {
    icon: Network,
    route: (id: string) => linkOptions({ to: '/ipam/prefixes/$prefixId', params: { prefixId: id } }),
  },
  ipRange: {
    icon: Ruler,
    route: (id: string) => linkOptions({ to: '/ipam/ip-ranges/$ipRangeId', params: { ipRangeId: id } }),
  },
  vlan: { icon: Layers, route: (id: string) => linkOptions({ to: '/ipam/vlans/$vlanId', params: { vlanId: id } }) },
  vlanGroup: {
    icon: Layers3,
    route: (id: string) => linkOptions({ to: '/ipam/vlan-groups/$vlanGroupId', params: { vlanGroupId: id } }),
  },
  vrf: { icon: Route, route: (id: string) => linkOptions({ to: '/ipam/vrfs/$vrfId', params: { vrfId: id } }) },
  asn: { icon: Globe, route: (id: string) => linkOptions({ to: '/ipam/asns/$asnId', params: { asnId: id } }) },
  ipamRole: {
    icon: Bookmark,
    route: (id: string) => linkOptions({ to: '/ipam/roles/$roleId', params: { roleId: id } }),
  },
  gateway: {
    icon: Waypoints,
    route: (id: string) => linkOptions({ to: '/ipam/gateways/$gatewayId', params: { gatewayId: id } }),
  },
  circuit: {
    icon: Spline,
    route: (id: string) => linkOptions({ to: '/circuits/circuits/$circuitId', params: { circuitId: id } }),
  },
  // A circuit side has no page of its own; ends show it next to its circuit chip.
  circuitTermination: { icon: CircleDot, route: null },
  circuitType: {
    icon: Shapes,
    route: (id: string) => linkOptions({ to: '/circuits/circuit-types/$typeId', params: { typeId: id } }),
  },
  provider: {
    icon: Building,
    route: (id: string) => linkOptions({ to: '/circuits/providers/$providerId', params: { providerId: id } }),
  },
  providerNetwork: {
    icon: Waypoints,
    route: (id: string) => linkOptions({ to: '/circuits/provider-networks/$networkId', params: { networkId: id } }),
  },
  bgpSession: {
    icon: ArrowLeftRight,
    route: (id: string) => linkOptions({ to: '/bgp/sessions/$sessionId', params: { sessionId: id } }),
  },
  peerGroup: {
    icon: Users,
    route: (id: string) => linkOptions({ to: '/bgp/peer-groups/$peerGroupId', params: { peerGroupId: id } }),
  },
  prefixList: {
    icon: List,
    route: (id: string) => linkOptions({ to: '/bgp/prefix-lists/$prefixListId', params: { prefixListId: id } }),
  },
  // A rule has no page of its own; it is edited on its prefix list.
  prefixListRule: { icon: ListOrdered, route: null },
  tag: { icon: Tag, route: (id: string) => linkOptions({ to: '/tags/$tagId', params: { tagId: id } }) },
  region: {
    icon: Earth,
    route: (id: string) => linkOptions({ to: '/dcim/regions/$regionId', params: { regionId: id } }),
  },
  facility: {
    icon: Building2,
    route: (id: string) => linkOptions({ to: '/dcim/facilities/$facilityId', params: { facilityId: id } }),
  },
  // Colocation detail lives under its facility, so the chip cannot build the route from an id alone.
  colocation: { icon: Hotel, route: null },
  cluster: { icon: Boxes, route: null },
  organization: { icon: Briefcase, route: null },
} satisfies Record<string, EntityKindDef>;

export type EntityKind = keyof typeof KINDS;

export function entityIcon(kind: EntityKind): LucideIcon {
  return KINDS[kind].icon;
}

export function entityLink(kind: EntityKind, id: string): LinkOptions | null {
  const { route } = KINDS[kind];
  return route ? route(id) : null;
}

export const EntityChip = createEntityChip(KINDS);

export const EntityFact = createEntityFact(KINDS);
