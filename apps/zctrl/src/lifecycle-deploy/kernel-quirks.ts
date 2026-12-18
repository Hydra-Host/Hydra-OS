export const PCI_REALLOC_OFF_DEVICE_TYPES: ReadonlySet<string> = new Set(['poweredge-xe9780']);

// bluefield-3 supernics on the xe9680 can leave device-tlb invalidations unanswered, which stalls the live kernel in vt-d
export const PCI_NOATS_DEVICE_TYPES: ReadonlySet<string> = new Set(['poweredge-xe9680']);

export function needsPciReallocOffFromSlug(deviceType: string | null | undefined): boolean {
  return deviceType !== null && deviceType !== undefined && PCI_REALLOC_OFF_DEVICE_TYPES.has(deviceType);
}

export function needsPciReallocOff(deviceData: Record<string, unknown> | null | undefined): boolean {
  const deviceType = deviceData?.['device_type'];
  return typeof deviceType === 'string' && needsPciReallocOffFromSlug(deviceType);
}
