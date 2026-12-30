// Accelerator/baseboard-subcomponent chassis, never the host: AMI's MI300X HMC lists only OAM_0..7,
// UBB, RETIMER_*, EROT and *_FPGA; HGX exposes an HGX_Baseboard_N GPU baseboard with no NICs/storage.
const ACCELERATOR_CHASSIS_RE =
  /^(?:OAM|UBB|HGX|GPU|RETIMER|NVSWITCH|NVLINK|EROT|PCIESWITCH)(?:[_-]?\d+)?$|^HGX[_-]Baseboard(?:[_-]?\d+)?$|FPGA$/i;

/** A member id or path of the Systems or Chassis collection that names an accelerator or its baseboard. */
export function isAcceleratorMember(path: string): boolean {
  return ACCELERATOR_CHASSIS_RE.test(path.replace(/\/+$/, '').split('/').pop() ?? '');
}

/** A Systems-collection member that is the host, not an accelerator baseboard. */
export function isHostSystemPath(path: string): boolean {
  return !isAcceleratorMember(path);
}

/** The host among the Systems member paths, or the first member when none is a host. */
export function selectHostSystemPath(paths: readonly (string | null)[]): string | null {
  return paths.find((path) => path !== null && isHostSystemPath(path)) ?? paths[0] ?? null;
}
