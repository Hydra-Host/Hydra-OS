import {
  GPT_SECONDARY_HEADER_BYTES,
  GPT_TAIL_SLACK_BYTES,
  LEGACY_BIOS_OFFSET,
  LEGACY_BIOS_SIZE,
  LEGACY_BOOT_OFFSET,
  LEGACY_BOOT_SIZE,
  LEGACY_ROOT_OFFSET,
  UEFI_EFI_OFFSET,
  UEFI_EFI_SIZE,
  UEFI_ROOT_OFFSET,
} from '@repo/utils';

export function computeUefiPartitionGeometry(diskSize: number): Record<string, number>;
export function computeUefiPartitionGeometry(diskSize: bigint): Record<string, bigint>;
export function computeUefiPartitionGeometry(
  diskSize: number | bigint,
): Record<string, number> | Record<string, bigint> {
  if (typeof diskSize === 'bigint') {
    const rootSize =
      diskSize - BigInt(UEFI_ROOT_OFFSET) - BigInt(GPT_SECONDARY_HEADER_BYTES) - BigInt(GPT_TAIL_SLACK_BYTES);
    return {
      efi_offset: BigInt(UEFI_EFI_OFFSET),
      efi_size: BigInt(UEFI_EFI_SIZE),
      root_offset: BigInt(UEFI_ROOT_OFFSET),
      root_size: rootSize,
    };
  }
  const rootSize = diskSize - UEFI_ROOT_OFFSET - GPT_SECONDARY_HEADER_BYTES - GPT_TAIL_SLACK_BYTES;
  return {
    efi_offset: UEFI_EFI_OFFSET,
    efi_size: UEFI_EFI_SIZE,
    root_offset: UEFI_ROOT_OFFSET,
    root_size: rootSize,
  };
}

export function computeLegacyPartitionGeometry(diskSize: number): Record<string, number>;
export function computeLegacyPartitionGeometry(diskSize: bigint): Record<string, bigint>;
export function computeLegacyPartitionGeometry(
  diskSize: number | bigint,
): Record<string, number> | Record<string, bigint> {
  if (typeof diskSize === 'bigint') {
    const rootSize =
      diskSize -
      BigInt(LEGACY_BOOT_SIZE) -
      BigInt(LEGACY_BOOT_OFFSET) -
      BigInt(GPT_SECONDARY_HEADER_BYTES) -
      BigInt(GPT_TAIL_SLACK_BYTES);
    return {
      bios_offset: BigInt(LEGACY_BIOS_OFFSET),
      bios_size: BigInt(LEGACY_BIOS_SIZE),
      boot_offset: BigInt(LEGACY_BOOT_OFFSET),
      boot_size: BigInt(LEGACY_BOOT_SIZE),
      root_offset: BigInt(LEGACY_ROOT_OFFSET),
      root_size: rootSize,
    };
  }
  const rootSize = diskSize - LEGACY_BOOT_SIZE - LEGACY_BOOT_OFFSET - GPT_SECONDARY_HEADER_BYTES - GPT_TAIL_SLACK_BYTES;
  return {
    bios_offset: LEGACY_BIOS_OFFSET,
    bios_size: LEGACY_BIOS_SIZE,
    boot_offset: LEGACY_BOOT_OFFSET,
    boot_size: LEGACY_BOOT_SIZE,
    root_offset: LEGACY_ROOT_OFFSET,
    root_size: rootSize,
  };
}
