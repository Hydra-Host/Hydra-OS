import { DeviceRole, IpStatus } from '@repo/database';
import { dump, load } from 'js-yaml';
import { z } from 'zod';
import type { DeviceContext } from '../device-context/device-context.types';
import type { NetplanPhase } from './netplan.service';
import { planNetplan, WILDCARD_DHCP, type NetplanNetwork } from './render/netplan';

const RouteSchema = z
  .object({
    to: z.string().min(1),
    via: z.string().min(1).optional(),
    metric: z.number().int().nonnegative().optional(),
  })
  .passthrough();

const NameserversSchema = z.object({ addresses: z.array(z.string().min(1)).min(1) }).passthrough();

const EthernetSchema = z
  .object({
    match: z
      .object({
        macaddress: z.string().min(1).optional(),
        name: z.string().min(1).optional(),
      })
      .optional(),
    dhcp4: z.boolean().optional(),
    mtu: z.number().int().positive().optional(),
    addresses: z.array(z.string().min(1)).optional(),
    routes: z.array(RouteSchema).optional(),
    nameservers: NameserversSchema.optional(),
    optional: z.boolean().optional(),
  })
  .passthrough();

const BondSchema = z
  .object({
    interfaces: z.array(z.string().min(1)).min(1),
    parameters: z.record(z.unknown()).optional(),
    macaddress: z.string().min(1).optional(),
    mtu: z.number().int().positive().optional(),
    dhcp4: z.boolean().optional(),
    addresses: z.array(z.string().min(1)).optional(),
    nameservers: NameserversSchema.optional(),
    routes: z.array(RouteSchema).optional(),
  })
  .passthrough();

const VlanSchema = z
  .object({
    id: z.number().int().min(1).max(4094),
    link: z.string().min(1),
    dhcp4: z.boolean().optional(),
    addresses: z.array(z.string().min(1)).min(1).optional(),
    mtu: z.number().int().positive().optional(),
    routes: z.array(RouteSchema).optional(),
    nameservers: NameserversSchema.optional(),
  })
  .passthrough();

const NetworkSchema = z
  .object({
    version: z.literal(2),
    ethernets: z.record(EthernetSchema),
    bonds: z.record(BondSchema).optional(),
    vlans: z.record(VlanSchema).optional(),
  })
  .passthrough();

type Network = z.infer<typeof NetworkSchema>;

// denylist: a DEPRECATED address is unassigned, matching zone controller DHCP reservations and DNS; RESERVED and DHCP still render
export function withoutDeprecatedIps(ctx: DeviceContext): DeviceContext {
  return {
    ...ctx,
    device: {
      ...ctx.device,
      interfaces: ctx.device.interfaces.map((iface) => ({
        ...iface,
        ipAddresses: iface.ipAddresses.filter((ip) => ip.status !== IpStatus.DEPRECATED),
      })),
    },
  };
}

export interface RenderedNetworkPlan {
  yaml: string;
  /** True only for a zone controller whose plan fell through to the catch-all (no enabled interface with a MAC address); `yaml` is then only the fallback. Servers keep the fallback with `noPlan` false. An operator override wins upstream in `NetplanService.resolveForDevice`, which returns it with `noPlan` false. */
  noPlan: boolean;
}

/** A zone controller whose planner fell through to the catch-all has no device-derived interface to configure. */
export function isNoZctrlPlan(ctx: DeviceContext, planned: NetplanNetwork): boolean {
  return ctx.device.role === DeviceRole.Bridge && planned === WILDCARD_DHCP;
}

export function renderNetworkPlanResult(ctx: DeviceContext, phase: NetplanPhase): RenderedNetworkPlan {
  const planned = planNetplan(withoutDeprecatedIps(ctx), phase);
  const noPlan = isNoZctrlPlan(ctx, planned);
  const { bonds, ethernets, vlans, version } = validateNetwork({
    ...planned,
    ...(planned.bonds
      ? {
          bonds: Object.fromEntries(
            Object.entries(planned.bonds).map(([name, bond]) => [
              name,
              { ...bond, ...(bond.parameters ? { parameters: normalizeBondParameters(bond.parameters) } : {}) },
            ]),
          ),
        }
      : {}),
  });

  // pinned so a NetworkManager default elsewhere in /etc/netplan can't take these interfaces over
  const yaml = normalizeNetplanYaml({
    network: {
      ...(bonds ? { bonds } : {}),
      ethernets,
      ...(vlans ? { vlans } : {}),
      renderer: 'networkd',
      version,
    },
  });
  return { yaml, noPlan };
}

// the 'empty' null style keeps `ethernets:` bare but leaves a trailing space, hence the strip
export function normalizeNetplanYaml(yaml: string | object): string {
  return dump(typeof yaml === 'string' ? load(yaml) : yaml, {
    indent: 2,
    noRefs: true,
    lineWidth: -1,
    sortKeys: false,
    noCompatMode: true,
    quotingType: '"',
    styles: { '!!null': 'empty' },
  })
    .replace(/[ \t]+$/gm, '')
    .replace(/\n$/, '');
}

function validateNetwork(input: unknown): Network {
  const plan = { network: NetworkSchema.parse(input) };
  const ethernetNames = new Set(Object.keys(plan.network.ethernets));
  const bondNames = new Set(Object.keys(plan.network.bonds ?? {}));
  const usedBondMembers = new Set<string>();

  for (const [bondName, bond] of Object.entries(plan.network.bonds ?? {})) {
    for (const member of bond.interfaces) {
      if (!ethernetNames.has(member)) {
        throw new Error(`Network plan bond ${bondName} references missing ethernet ${member}`);
      }
      if (usedBondMembers.has(member)) throw new Error(`Network plan ethernet ${member} belongs to more than one bond`);
      usedBondMembers.add(member);
    }
  }

  for (const [vlanName, vlan] of Object.entries(plan.network.vlans ?? {})) {
    if (!ethernetNames.has(vlan.link) && !bondNames.has(vlan.link)) {
      throw new Error(`Network plan VLAN ${vlanName} references missing link ${vlan.link}`);
    }
  }

  const addressOwners = new Map<string, string>();
  for (const [name, endpoint] of [
    ...Object.entries(plan.network.ethernets),
    ...Object.entries(plan.network.bonds ?? {}),
    ...Object.entries(plan.network.vlans ?? {}),
  ]) {
    for (const address of endpoint.addresses ?? []) {
      const existing = addressOwners.get(address);
      if (existing && existing !== name) {
        throw new Error(`Network plan address ${address} is assigned to both ${existing} and ${name}`);
      }
      addressOwners.set(address, name);
    }
  }

  return plan.network;
}

function normalizeBondParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(parameters).map(([key, value]) => [
      key,
      typeof value === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) ? Number(value) : value,
    ]),
  );
}
