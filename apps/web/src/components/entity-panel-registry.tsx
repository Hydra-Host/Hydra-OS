import { peerGroupPanel } from '~/routes/_app/bgp/peer-groups/-panel';
import { prefixListRulePanel } from '~/routes/_app/bgp/prefix-list-rules/-panel';
import { prefixListPanel } from '~/routes/_app/bgp/prefix-lists/-panel';
import { bgpSessionPanel } from '~/routes/_app/bgp/sessions/-panel';
import { circuitTerminationPanel } from '~/routes/_app/circuits/circuit-terminations/-panel';
import { circuitTypePanel } from '~/routes/_app/circuits/circuit-types/-panel';
import { circuitPanel } from '~/routes/_app/circuits/circuits/-panel';
import { providerNetworkPanel } from '~/routes/_app/circuits/provider-networks/-panel';
import { providerPanel } from '~/routes/_app/circuits/providers/-panel';
import { colocationPanel } from '~/routes/_app/dcim/facilities/$facilityId/colocations/-panel';
import { facilityPanel } from '~/routes/_app/dcim/facilities/-panel';
import { rackRolePanel } from '~/routes/_app/dcim/rack-roles/-panel';
import { rackPanel } from '~/routes/_app/dcim/racks/-panel';
import { regionPanel } from '~/routes/_app/dcim/regions/-panel';
import { zonePanel } from '~/routes/_app/dcim/zones/-panel';
import { deviceModelPanel } from '~/routes/_app/device-models/-panel';
import { asnPanel } from '~/routes/_app/ipam/asns/-panel';
import { gatewayPanel } from '~/routes/_app/ipam/gateways/-panel';
import { ipAddressPanel } from '~/routes/_app/ipam/ip-addresses/-panel';
import { ipRangePanel } from '~/routes/_app/ipam/ip-ranges/-panel';
import { prefixPanel } from '~/routes/_app/ipam/prefixes/-panel';
import { ipamRolePanel } from '~/routes/_app/ipam/roles/-panel';
import { manufacturerPanel } from '~/routes/_app/manufacturers/-panel';
import { tagPanel } from '~/routes/_app/tags/-panel';
import { cablePanel } from './cables/cable-panel';
import {
  cduPanel,
  patchPanelPanel,
  pduPanel,
  rackBrushPanel,
  routerPanel,
  serverPanel,
  switchPanel,
  zctrlPanel,
} from './devices/device-panel';
import { interfacePanel } from './interfaces/interface-panel';
import {
  consolePortPanel,
  consoleServerPortPanel,
  frontPortPanel,
  powerOutletPanel,
  powerPortPanel,
  rearPortPanel,
} from './ports/port-panel';
import { vlanGroupPanel } from './vlan-groups/vlan-group-panel';
import { vlanPanel } from './vlans/vlan-panel';
import { vrfPanel } from './vrfs/vrf-panel';

import type { PanelContent } from '@repo/ui/components/entity-panel';
import type { EntityKind } from './entity-chip';

/** One entry per list page that opens `EntityPanel`; each page ticket adds its own `-panel.tsx` here. */
export const panelRegistry: Partial<Record<EntityKind, PanelContent>> = {
  asn: asnPanel,
  bgpSession: bgpSessionPanel,
  // Key stays `bridge`: entity-chip still keys the stored Bridge device role that way.
  bridge: zctrlPanel,
  cable: cablePanel,
  cdu: cduPanel,
  circuit: circuitPanel,
  circuitTermination: circuitTerminationPanel,
  circuitType: circuitTypePanel,
  colocation: colocationPanel,
  consolePort: consolePortPanel,
  consoleServerPort: consoleServerPortPanel,
  deviceModel: deviceModelPanel,
  facility: facilityPanel,
  frontPort: frontPortPanel,
  gateway: gatewayPanel,
  interface: interfacePanel,
  ipAddress: ipAddressPanel,
  ipRange: ipRangePanel,
  ipamRole: ipamRolePanel,
  manufacturer: manufacturerPanel,
  patchPanel: patchPanelPanel,
  pdu: pduPanel,
  peerGroup: peerGroupPanel,
  powerOutlet: powerOutletPanel,
  powerPort: powerPortPanel,
  prefix: prefixPanel,
  prefixList: prefixListPanel,
  prefixListRule: prefixListRulePanel,
  provider: providerPanel,
  providerNetwork: providerNetworkPanel,
  rack: rackPanel,
  rackBrush: rackBrushPanel,
  rackRole: rackRolePanel,
  rearPort: rearPortPanel,
  region: regionPanel,
  router: routerPanel,
  server: serverPanel,
  switch: switchPanel,
  tag: tagPanel,
  vlan: vlanPanel,
  vlanGroup: vlanGroupPanel,
  vrf: vrfPanel,
  zone: zonePanel,
};
