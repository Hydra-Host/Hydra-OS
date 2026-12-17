import { isIPv4 } from 'node:net';

import { isRoutableUnicastIpv4 } from '@repo/utils';

import { chooseNakTarget, chooseReplyTarget } from './broadcast-socket.js';
import { ZERO_IP, dhcpMessages, isIpxeUserClass } from './dhcp-engine-helpers.js';
import { isPxeRequest, leaseOutcome, pxeFields, pxeMode } from './dhcp-engine-pxe.js';
import { subnetServerId } from './dhcp-engine-subnets.js';
import type { DhcpReply, EngineReplyContext } from './dhcp-engine.types.js';
import {
  DHCPACK,
  DHCPNAK,
  type DhcpOption,
  OPT_BOOTFILE,
  OPT_BROADCAST,
  OPT_DNS_SERVERS,
  OPT_LEASE_TIME,
  OPT_PARAM_REQ_LIST,
  OPT_REBINDING_TIME,
  OPT_RENEWAL_TIME,
  OPT_ROUTER,
  OPT_SUBNET_MASK,
  OPT_TFTP_SERVER,
  OPT_USER_CLASS,
  OPT_VENDOR_ENCAP,
  encodeIp,
  encodeIps,
  encodeUint32,
} from './dhcp-options.js';
import { type DhcpMessage, buildReply } from './protocol.js';
import type { PxeObserver } from './pxe-decision.js';
import type { Subnet } from './subnet.js';

export function operatorOptions(request: DhcpMessage, subnet: Subnet): DhcpOption[] {
  if (subnet.config.dhcpOptions.length === 0) {
    return [];
  }
  const prl = request.options.get(OPT_PARAM_REQ_LIST);
  // An operator 43 (e.g. Junos ZTP) would read as a PXE-discovery invitation to a PXE ROM.
  const pxe = isPxeRequest(request);
  return subnet.config.dhcpOptions
    .filter((spec) => !(pxe && spec.code === OPT_VENDOR_ENCAP))
    .filter((spec) => spec.force || prl === undefined || prl.includes(spec.code))
    .map((spec) => ({ code: spec.code, value: spec.value }));
}

export function bootFields(
  request: DhcpMessage,
  subnet: Subnet,
): {
  siaddr?: string;
  fileField?: string;
  snameField?: string;
  options: DhcpOption[];
} {
  const { bootBootfile, bootServerName, bootServerAddress } = subnet.config;
  if (bootBootfile === '' && bootServerName === '' && bootServerAddress === '') {
    return { options: [] };
  }

  const prl = request.options.get(OPT_PARAM_REQ_LIST);
  const requests = (code: number): boolean => prl !== undefined && prl.includes(code);

  const options: DhcpOption[] = [];
  let fileField: string | undefined;
  let snameField: string | undefined;

  const suppressBootfile = isIpxeUserClass(request.options.get(OPT_USER_CLASS));
  if (bootBootfile !== '' && !suppressBootfile) {
    if (requests(OPT_BOOTFILE)) {
      // Some UEFI PXE ROMs (Dell iDRAC7) over-read an unterminated opt-67 and mangle the NBP
      // filename -> PXE-E18; NUL-terminate it as dnsmasq does (len+1).
      options.push({
        code: OPT_BOOTFILE,
        value: Buffer.concat([Buffer.from(bootBootfile, 'ascii'), Buffer.from([0])]),
      });
    } else {
      fileField = bootBootfile;
    }
  }
  if (bootServerName !== '') {
    if (requests(OPT_TFTP_SERVER)) {
      options.push({ code: OPT_TFTP_SERVER, value: Buffer.from(bootServerName, 'ascii') });
    } else {
      snameField = bootServerName;
    }
  }

  const siaddr = bootServerAddress !== '' ? bootServerAddress : undefined;
  return { siaddr, fileField, snameField, options };
}

export function nakReply(request: DhcpMessage, serverId: string, observer: PxeObserver): DhcpReply {
  // only the authoritative dispatch refuses an address, so no subnet is needed to name the mode
  if (isPxeRequest(request)) observer.onDecision(request.chaddr, 'nak', 'AUTHORITATIVE');
  // A NAK carries no subnet-scoped options, so it needs no subnet and is always emittable.
  const reply = buildReply(request, {
    messageType: DHCPNAK,
    yiaddr: ZERO_IP,
    serverId,
    options: [],
    forceBroadcast: true,
  });
  dhcpMessages.add(1, { type: 'nak' });
  return { reply, target: chooseNakTarget(request), yiaddr: ZERO_IP, isNak: true, sourceIp: serverId };
}

// peerDnsIp is mutable engine state, so callers pass the value current at this call.
export function commonOptions(
  opts: {
    serverId: string;
    leaseTime?: number;
    broadcastFrom?: string;
    subnet?: Subnet;
  },
  allSubnets: readonly Subnet[],
  peerDnsIp: string | null,
): DhcpOption[] {
  const subnet = opts.subnet ?? allSubnets[0];
  if (subnet === undefined) return [];

  const options: DhcpOption[] = [{ code: OPT_SUBNET_MASK, value: encodeIp(subnet.subnetMask) }];
  if (opts.broadcastFrom !== undefined) {
    options.push({ code: OPT_BROADCAST, value: encodeIp(subnet.broadcastAddress(opts.broadcastFrom)) });
  }
  if (subnet.config.routers.length > 0) {
    options.push({ code: OPT_ROUTER, value: encodeIps(subnet.config.routers) });
  }
  const dnsServers = dnsResolvers(opts.serverId, subnet, peerDnsIp);
  if (dnsServers.length > 0) {
    options.push({ code: OPT_DNS_SERVERS, value: encodeIps(dnsServers) });
  }
  if (opts.leaseTime !== undefined) {
    const lease = opts.leaseTime;
    options.push({ code: OPT_LEASE_TIME, value: encodeUint32(lease) });
    // T1=25%, T2=50% of lease — matches our legacy Kea config, not Kea's 50%/87.5% default.
    options.push({ code: OPT_RENEWAL_TIME, value: encodeUint32(Math.floor(lease * 0.25)) });
    options.push({ code: OPT_REBINDING_TIME, value: encodeUint32(Math.floor(lease * 0.5)) });
  }
  return options;
}

function dnsResolvers(serverId: string, subnet: Subnet, peerDnsIp: string | null): string[] {
  if (subnet.config.dnsServers.length > 0) return subnet.config.dnsServers;
  if (!subnet.config.dnsSelf || serverId === ZERO_IP || !isIPv4(serverId)) return [];
  const peer = peerDnsIp;
  // The peer DNS IP is resolved globally and may sit on another subnet; an out-of-CIDR
  // resolver would be unreachable for this subnet's clients, so gate on containsIp.
  if (peer !== null && peer !== serverId && isRoutableUnicastIpv4(peer) && subnet.containsIp(peer)) {
    return [serverId, peer];
  }
  return [serverId];
}

export function buildOfferOrAck(
  ctx: EngineReplyContext,
  request: DhcpMessage,
  serverId: string,
  messageType: number,
  address: string,
  granted: number,
  subnet: Subnet,
): DhcpReply {
  const effectiveServerId = subnetServerId(subnet, serverId);
  const pxe = pxeFields(request, subnet, ctx.allSubnets, ctx.noteClientArch);
  const boot = bootFields(request, subnet);
  if (isPxeRequest(request)) {
    ctx.observer.onDecision(request.chaddr, leaseOutcome(request, pxe, boot), pxeMode(subnet, ctx.mode));
  } else {
    const outcome = messageType === DHCPACK ? 'leased' : 'offered';
    ctx.observer.onClientLease?.(request.chaddr, outcome, pxeMode(subnet, ctx.mode), address);
  }
  const base = [
    ...commonOptions(
      { serverId: effectiveServerId, leaseTime: granted, broadcastFrom: address, subnet },
      ctx.allSubnets,
      ctx.peerDnsIp,
    ),
    ...pxe.options,
    ...boot.options,
  ];
  const operator = operatorOptions(request, subnet);
  const operatorCodes = new Set(operator.map((tlv) => tlv.code));
  const filtered = base.filter((tlv) => !operatorCodes.has(tlv.code));
  const ciaddr = messageType === DHCPACK && request.ciaddr !== ZERO_IP ? request.ciaddr : undefined;
  const reply = buildReply(request, {
    messageType,
    yiaddr: address,
    ciaddr,
    siaddr: boot.siaddr ?? pxe.siaddr ?? effectiveServerId,
    bootfile: boot.fileField ?? pxe.bootfile,
    serverName: boot.snameField,
    serverId: effectiveServerId,
    options: [...filtered, ...operator],
  });
  dhcpMessages.add(1, { type: messageType === DHCPACK ? 'ack' : 'offer' });
  return { reply, target: chooseReplyTarget(request), yiaddr: address, sourceIp: effectiveServerId };
}

export function informReply(
  ctx: EngineReplyContext,
  request: DhcpMessage,
  serverId: string,
  subnet: Subnet,
): DhcpReply {
  const sid = subnetServerId(subnet, serverId);
  const operator = operatorOptions(request, subnet);
  const operatorCodes = new Set(operator.map((tlv) => tlv.code));
  const base = [
    ...commonOptions({ serverId: sid, subnet }, ctx.allSubnets, ctx.peerDnsIp),
    ...bootFields(request, subnet).options,
  ].filter((tlv) => !operatorCodes.has(tlv.code));
  const ciaddr = request.ciaddr !== ZERO_IP ? request.ciaddr : undefined;
  const reply = buildReply(request, {
    messageType: DHCPACK,
    yiaddr: ZERO_IP,
    ciaddr,
    serverId: sid,
    options: [...base, ...operator],
  });
  dhcpMessages.add(1, { type: 'ack' });
  return { reply, target: chooseReplyTarget(request), yiaddr: ZERO_IP, sourceIp: sid };
}
