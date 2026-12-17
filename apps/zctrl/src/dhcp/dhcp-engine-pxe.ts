import { type ReplyTarget, chooseReplyTarget } from './broadcast-socket.js';
import { PXE_VENDOR_PREFIX, ZERO_IP, dhcpMessages, isIpxeUserClass, pxeVendorEncap } from './dhcp-engine-helpers.js';
import { proxyMacAllowed, subnetMode, subnetServerId } from './dhcp-engine-subnets.js';
import type { DhcpReply, EngineReplyContext } from './dhcp-engine.types.js';
import {
  DHCPACK,
  DHCPDISCOVER,
  DHCPINFORM,
  DHCPOFFER,
  DHCPREQUEST,
  type DhcpOption,
  OPT_BOOTFILE,
  OPT_CLIENT_ARCH,
  OPT_TFTP_SERVER,
  OPT_USER_CLASS,
  OPT_VENDOR_CLASS,
  OPT_VENDOR_ENCAP,
} from './dhcp-options.js';
import type { DhcpMode } from './dhcp.config.js';
import { type DhcpMessage, buildReply } from './protocol.js';
import type { PxeDecision, PxeDecisionMode } from './pxe-decision.js';
import type { Subnet } from './subnet.js';

// the engine latches a per-MAC legacy-BIOS warning; bootfileFor calls it at the point it reads opt-93
export type NoteClientArch = (mac: string, clientArch: number) => void;

export function pxeMode(subnet: Subnet | null, engineMode: DhcpMode): PxeDecisionMode {
  const mode = subnet === null ? engineMode : subnetMode(subnet, engineMode);
  return mode === 'PROXY' ? 'PROXY' : 'AUTHORITATIVE';
}

export function isPxeRequest(request: DhcpMessage): boolean {
  const vendor = request.options.get(OPT_VENDOR_CLASS);
  if (vendor && vendor.toString('ascii').startsWith(PXE_VENDOR_PREFIX)) {
    return true;
  }
  return request.options.has(OPT_CLIENT_ARCH);
}

export function bootfileFor(
  request: DhcpMessage,
  subnet: Subnet,
  allSubnets: readonly Subnet[],
  noteClientArch: NoteClientArch,
): string {
  if (isIpxeUserClass(request.options.get(OPT_USER_CLASS))) {
    return '';
  }
  // per-device override (Device.ipxeBuildTarget) beats the subnet bootfile, even when the device is
  // reserved on another subnet (pxe on an untagged net, reserved ip on a tagged vlan)
  const override =
    subnet.bootByMac.get(request.chaddr) ??
    allSubnets.find((s) => s.bootByMac.has(request.chaddr))?.bootByMac.get(request.chaddr);
  const byArchMap = override?.bootfileByArch ?? subnet.config.bootfileByArch;
  const defaultBootfile = override?.bootfile ?? subnet.config.bootfile;
  const archOpt = request.options.get(OPT_CLIENT_ARCH);
  if (archOpt && archOpt.length >= 2) {
    const clientArch = archOpt.readUInt16BE(0);
    noteClientArch(request.chaddr, clientArch);
    const byArch = byArchMap.get(clientArch);
    if (byArch !== undefined) return byArch;
  }
  return defaultBootfile;
}

// Direct dnsmasq-style boot offer, so deliberately no opt60/opt43: Dell UEFI reads those as a
// PXE-discovery invitation, completes DORA and never TFTPs (PXE-E21). buildPxeProxyReply keeps them.
export function pxeFields(
  request: DhcpMessage,
  subnet: Subnet,
  allSubnets: readonly Subnet[],
  noteClientArch: NoteClientArch,
): { siaddr?: string; bootfile?: string; options: DhcpOption[] } {
  if (!isPxeRequest(request) || subnet.config.tftpServer === '') {
    return { options: [] };
  }
  const bootfile = bootfileFor(request, subnet, allSubnets, noteClientArch);
  const options: DhcpOption[] = [{ code: OPT_TFTP_SERVER, value: Buffer.from(subnet.config.tftpServer, 'ascii') }];
  if (bootfile !== '') {
    // Some UEFI PXE ROMs (Dell iDRAC7) over-read an unterminated opt-67 and mangle the NBP
    // filename ("ipxe-amd64.efi" -> "ipxe-amd64.efiij") -> PXE-E18; NUL-terminate as dnsmasq does.
    options.push({ code: OPT_BOOTFILE, value: Buffer.concat([Buffer.from(bootfile, 'ascii'), Buffer.from([0])]) });
  }
  return { siaddr: subnet.config.tftpServer, bootfile: bootfile || undefined, options };
}

// an iPXE client chains from its embedded script, so a reply without a bootfile still boots it
export function leaseOutcome(
  request: DhcpMessage,
  pxe: { bootfile?: string; options: DhcpOption[] },
  boot: { fileField?: string; options: DhcpOption[] },
): PxeDecision {
  if (isIpxeUserClass(request.options.get(OPT_USER_CLASS))) return 'leased';
  const offersBoot =
    (boot.fileField ?? pxe.bootfile) !== undefined ||
    [...pxe.options, ...boot.options].some((tlv) => tlv.code === OPT_BOOTFILE);
  return offersBoot ? 'leased' : 'leased-no-boot';
}

export function buildPxeProxyReply(
  request: DhcpMessage,
  serverId: string,
  messageType: number,
  subnet: Subnet,
  allSubnets: readonly Subnet[],
  noteClientArch: NoteClientArch,
): DhcpReply {
  // PXE next-step must be reachable from this subnet — its own server IP, not the global primary.
  const sid = subnetServerId(subnet, serverId);
  const bootfile = bootfileFor(request, subnet, allSubnets, noteClientArch);
  const siaddr = subnet.config.tftpServer || sid;
  const options: DhcpOption[] = [{ code: OPT_VENDOR_CLASS, value: Buffer.from(PXE_VENDOR_PREFIX, 'ascii') }];
  if (subnet.config.tftpServer !== '') {
    options.push({ code: OPT_TFTP_SERVER, value: Buffer.from(subnet.config.tftpServer, 'ascii') });
  }
  if (bootfile !== '') {
    // Some UEFI PXE ROMs (Dell iDRAC7) over-read an unterminated opt-67 and mangle the NBP
    // filename ("ipxe-amd64.efi" -> "ipxe-amd64.efiij") -> PXE-E18; NUL-terminate as dnsmasq does.
    options.push({ code: OPT_BOOTFILE, value: Buffer.concat([Buffer.from(bootfile, 'ascii'), Buffer.from([0])]) });
    options.push({ code: OPT_VENDOR_ENCAP, value: pxeVendorEncap() });
  }

  const reply = buildReply(request, {
    messageType,
    yiaddr: ZERO_IP,
    serverId: sid,
    siaddr,
    bootfile: bootfile || undefined,
    options,
  });

  dhcpMessages.add(1, { type: messageType === DHCPACK ? 'ack' : 'offer' });
  const target: ReplyTarget = chooseReplyTarget(request);
  return { reply, target, yiaddr: ZERO_IP, sourceIp: sid };
}

// :4011 traffic; selectSubnet runs only for a PXE REQUEST/INFORM, so it moves the group hint only then.
export function handlePxePort(
  ctx: EngineReplyContext,
  request: DhcpMessage,
  serverId: string,
  selectSubnet: () => Subnet | null,
): DhcpReply | null {
  if (isPxeRequest(request) && (request.messageType === DHCPREQUEST || request.messageType === DHCPINFORM)) {
    const subnet = selectSubnet() ?? ctx.allSubnets[0];
    if (subnet === undefined) {
      ctx.observer.onDecision(request.chaddr, 'no-subnet', pxeMode(null, ctx.mode));
      return null;
    }
    // allowlist is PROXY-only: AUTHORITATIVE also binds :4011 for its own PXE replies and must not be filtered
    if (subnetMode(subnet, ctx.mode) === 'PROXY' && !proxyMacAllowed(subnet, request.chaddr)) {
      ctx.observer.onDecision(request.chaddr, 'refused-allowlist', 'PROXY');
      return null;
    }
    const ack = buildPxeProxyReply(request, serverId, DHCPACK, subnet, ctx.allSubnets, ctx.noteClientArch);
    ctx.observer.onDecision(request.chaddr, 'offered', pxeMode(subnet, ctx.mode));
    return ack;
  }
  return null;
}

export function handleProxy(
  ctx: EngineReplyContext,
  request: DhcpMessage,
  serverId: string,
  onPxePort: boolean,
  selectedSubnet: Subnet | null,
): DhcpReply | null {
  if (!isPxeRequest(request)) {
    return null;
  }
  // Ingress-selected subnet supplies the right TFTP/bootfile in a multi-subnet zone.
  const subnet = selectedSubnet ?? ctx.allSubnets[0];
  if (subnet === undefined) {
    ctx.observer.onDecision(request.chaddr, 'no-subnet', 'PROXY');
    return null;
  }
  if (!proxyMacAllowed(subnet, request.chaddr)) {
    ctx.observer.onDecision(request.chaddr, 'refused-allowlist', 'PROXY');
    return null;
  }
  if (!onPxePort && request.messageType === DHCPDISCOVER) {
    const offer = buildPxeProxyReply(request, serverId, DHCPOFFER, subnet, ctx.allSubnets, ctx.noteClientArch);
    ctx.observer.onDecision(request.chaddr, 'offered', 'PROXY');
    return offer;
  }
  if (onPxePort && (request.messageType === DHCPREQUEST || request.messageType === DHCPINFORM)) {
    return buildPxeProxyReply(request, serverId, DHCPACK, subnet, ctx.allSubnets, ctx.noteClientArch);
  }
  return null;
}
