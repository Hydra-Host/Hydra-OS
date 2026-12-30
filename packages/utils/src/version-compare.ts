// Dot-segment comparison: numeric where both segments are numeric, locale-aware
// string collation (localeCompare) otherwise, with missing segments read as 0.
// Not full semver: no pre-release or build-metadata ordering.
export function compareVersions(a: string, b: string): number {
  const aParts = a.split('.');
  const bParts = b.split('.');
  const length = Math.max(aParts.length, bParts.length);
  for (let index = 0; index < length; index += 1) {
    const aPart = aParts[index] ?? '0';
    const bPart = bParts[index] ?? '0';
    const aNum = Number(aPart);
    const bNum = Number(bPart);
    if (Number.isFinite(aNum) && Number.isFinite(bNum)) {
      if (aNum !== bNum) {
        return aNum < bNum ? -1 : 1;
      }
      continue;
    }
    const cmp = aPart.localeCompare(bPart);
    if (cmp !== 0) {
      return cmp;
    }
  }
  return 0;
}
