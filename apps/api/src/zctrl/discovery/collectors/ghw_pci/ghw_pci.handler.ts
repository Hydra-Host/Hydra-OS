import { Injectable } from '@nestjs/common';
import type {
  CollectorContext,
  CollectorHandler,
  DeviceMutation,
  GpuUpsert,
  PciDeviceUpsert,
} from '../collector.types';
import { type GhwPciInput, ghwPciDeviceSchema, ghwPciSchema } from './ghw_pci.schema';

// Intel Gaudi (Habana Labs) cards are PCI "processing accelerators": nvidia-smi does not report them, so the PCI bus is
// where discovery sees them. Memory is the card's HBM as its own tool (hl-smi) reports it.
const HABANA_VENDOR_ID = '1da3';
const HABANA_MODELS: Record<string, { model: string; memoryTotalMb: number }> = {
  '1020': { model: 'Intel Gaudi2', memoryTotalMb: 98304 },
};

function nvidiaReportedGpus(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return false;
  const gpus = (raw as { gpus?: unknown }).gpus;
  return Array.isArray(gpus) && gpus.length > 0;
}

@Injectable()
export class GhwPciHandler implements CollectorHandler<GhwPciInput> {
  readonly name = 'ghw_pci' as const;
  readonly schema = ghwPciSchema;

  async handle(input: GhwPciInput, ctx?: CollectorContext): Promise<DeviceMutation> {
    const devices: PciDeviceUpsert[] = [];
    const failures: string[] = [];

    input.pci.Devices.forEach((raw, idx) => {
      const parsed = ghwPciDeviceSchema.safeParse(raw);
      if (!parsed.success) {
        failures.push(`Devices[${idx}]`);
        return;
      }
      const dev = parsed.data;
      devices.push({
        address: dev.address,
        vendorId: dev.vendor.id,
        vendorName: dev.vendor.name || null,
        productId: dev.product.id,
        productName: dev.product.name || null,
        className: dev.class?.name || null,
        subclassName: dev.subclass?.name || null,
        driver: dev.driver || null,
        subsystemVendorId: null,
        subsystemProductId: dev.subsystem?.id || null,
      });
    });

    const warnings =
      failures.length > 0
        ? [`ghw_pci: ${failures.length}/${input.pci.Devices.length} devices skipped (malformed)`]
        : undefined;

    // GPU rows are keyed by index and the nvidia collector numbers its own, so a host with NVIDIA GPUs is left to it
    const gaudiGpus: GpuUpsert[] = nvidiaReportedGpus(ctx?.rawBundle?.nvidia)
      ? []
      : devices
          .filter((d) => d.vendorId.toLowerCase() === HABANA_VENDOR_ID && d.productId.toLowerCase() in HABANA_MODELS)
          .sort((a, b) => a.address.localeCompare(b.address))
          .map((d, index) => ({
            index,
            vendor: 'INTEL' as const,
            pciBusId: d.address,
            ...HABANA_MODELS[d.productId.toLowerCase()]!,
          }));

    return {
      upserts: devices.length ? { pciDevices: devices, ...(gaudiGpus.length ? { gpus: gaudiGpus } : {}) } : undefined,
      warnings,
      pciDevicesPartial: failures.length > 0,
    };
  }
}
