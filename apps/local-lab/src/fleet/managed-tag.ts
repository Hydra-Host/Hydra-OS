// second copy of apps/local-sim/scripts/local/host_names.py (no runtime boundary between the two);
// a domain defined before the rebrand carries the legacy namespace and tag, and still belongs to its slot.
const LEGACY_DOMAIN_NS = 'https://brokkr.local/sim/v1';
export const SIM_DOMAIN_NAMESPACES = ['https://hydraos.local/sim/v1', LEGACY_DOMAIN_NS] as const;

const slotName = (base: string, slot: number): string => (slot === 0 ? base : `${base}-s${slot}`);

export const managedTagsForSlot = (slot: number): readonly string[] => [
  slotName('hydraos-local', slot),
  slotName('brokkr-local', slot),
];
