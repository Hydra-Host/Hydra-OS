// Same CJS-interop shape as ./lab-contract.ts, for the contract's node-only local-state subpath.
type LabLocalStateModule = typeof import('@repo/local-lab-contract/local-state');

function hasDefaultExport<T extends object>(mod: T): mod is T & { default: T } {
  return 'default' in mod;
}

const resolved = await import('@repo/local-lab-contract/local-state');
const labLocalState: LabLocalStateModule = hasDefaultExport(resolved) ? resolved.default : resolved;

export default labLocalState;
