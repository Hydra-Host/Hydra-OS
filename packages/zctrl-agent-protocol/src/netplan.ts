import { dump, load } from 'js-yaml';

// Shared netplan helpers: the hub (render split) and the agent (delivery guard, stage A/B
// install) call the same functions so the two sides cannot disagree on a document's shape.

/** The netplan sections that can define interfaces; both sides key off this one list. */
export const NETPLAN_SECTION_KEYS = ['ethernets', 'bonds', 'vlans', 'bridges'] as const;
export type NetplanSectionKey = (typeof NETPLAN_SECTION_KEYS)[number];

type Mapping = Record<string, unknown>;

function isMapping(value: unknown): value is Mapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Takes the already-parsed `network:` mapping (not YAML text) so callers keep their own
// YAML loading policy.
export function netplanDefinesInterfaces(network: unknown): boolean {
  if (!isMapping(network)) return false;
  return NETPLAN_SECTION_KEYS.some((key) => {
    const section = network[key];
    return isMapping(section) && Object.keys(section).length > 0;
  });
}

export interface NetplanSplit {
  /** File A: everything except the protected interface and its dependents. */
  a: string;
  /** File B: the protected interface and its dependents; '' when `iface` is not in the render. */
  b: string;
  /** True when a bond is part of the protected set (netplan try is unreliable on bonds). */
  protectedInBond: boolean;
}

function parseNetwork(yaml: string): Mapping {
  const root = load(yaml);
  if (!isMapping(root) || !isMapping(root.network)) {
    throw new Error('netplan YAML has no `network:` mapping');
  }
  return root.network;
}

function sectionOf(network: Mapping, key: NetplanSectionKey): Mapping {
  const section = network[key];
  return isMapping(section) ? section : {};
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

// The protected set is the dependency closure of `iface`: a VLAN drags its link; a bond or
// Linux bridge drags every member and every member drags its bond/bridge; VLANs follow.
function protectedNames(network: Mapping, iface: string): Set<string> {
  const ethernets = sectionOf(network, 'ethernets');
  const bonds = sectionOf(network, 'bonds');
  const vlans = sectionOf(network, 'vlans');
  const bridges = sectionOf(network, 'bridges');
  const known = (name: string) => name in ethernets || name in bonds || name in vlans || name in bridges;
  if (!known(iface)) return new Set();

  const set = new Set<string>([iface]);
  for (let grew = true; grew;) {
    grew = false;
    const add = (name: string) => {
      if (!set.has(name) && known(name)) {
        set.add(name);
        grew = true;
      }
    };
    for (const [name, entry] of Object.entries(vlans)) {
      const link = isMapping(entry) && typeof entry.link === 'string' ? entry.link : undefined;
      if (link === undefined) continue;
      if (set.has(link)) add(name);
      if (set.has(name)) add(link);
    }
    for (const aggregate of [bonds, bridges]) {
      for (const [name, entry] of Object.entries(aggregate)) {
        const members = isMapping(entry) ? stringList(entry.interfaces) : [];
        if (set.has(name) || members.some((m) => set.has(m))) {
          add(name);
          members.forEach(add);
        }
      }
    }
  }
  return set;
}

// Deterministic document shape: version and renderer first, then the interface sections in a
// fixed order (empty ones dropped), then (file A only) other `network:` keys in input order.
function buildDocument(network: Mapping, pick: (name: string) => boolean, withExtras: boolean): Mapping {
  const out: Mapping = {};
  if ('version' in network) out.version = network.version;
  if ('renderer' in network) out.renderer = network.renderer;
  for (const key of NETPLAN_SECTION_KEYS) {
    const entries = Object.entries(sectionOf(network, key)).filter(([name]) => pick(name));
    if (entries.length > 0) out[key] = Object.fromEntries(entries);
  }
  if (!withExtras) return { network: out };
  const sectionKeys = new Set<string>(NETPLAN_SECTION_KEYS);
  for (const [key, value] of Object.entries(network)) {
    if (key === 'version' || key === 'renderer' || sectionKeys.has(key)) continue;
    out[key] = value;
  }
  return { network: out };
}

// noCompatMode keeps YAML 1.1 booleans (`dhcp4: no`) unquoted: netplan reads `no` as false but
// `'no'` as a string, so quoting them would turn a legacy template into an invalid render.
function dumpDocument(doc: Mapping): string {
  return dump(doc, { lineWidth: -1, noRefs: true, sortKeys: false, noCompatMode: true });
}

/**
 * Splits a netplan render into file A (everything else) and file B (the protected interface and
 * its dependents) so the agent can apply A plainly and B under a confirm-or-revert trial.
 * A + B is a partition of the input; neither document gains or loses an interface entry. When
 * `iface` is not in the render the input is returned verbatim as `a` with an empty `b`.
 */
export function splitNetplanByProtectedInterface(yaml: string, iface: string): NetplanSplit {
  const network = parseNetwork(yaml);
  const protectedSet = protectedNames(network, iface);
  if (protectedSet.size === 0) return { a: yaml, b: '', protectedInBond: false };

  const bonds = sectionOf(network, 'bonds');
  const protectedInBond = Object.keys(bonds).some((name) => protectedSet.has(name));
  const a = buildDocument(network, (name) => !protectedSet.has(name), true);
  const b = buildDocument(network, (name) => protectedSet.has(name), false);
  return { a: dumpDocument(a), b: dumpDocument(b), protectedInBond };
}
