import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

import { stripV4MappedPrefix } from '../common/ipv4-mapped';

type ListInterfaces = () => NodeJS.Dict<NetworkInterfaceInfo[]>;

function plainAddress(address: string): string {
  return stripV4MappedPrefix(address.trim()).toLowerCase();
}

// Read per call: an address added after boot (a VIP, a new NIC) must count at once.
export function createOwnAddressCheck(list: ListInterfaces = networkInterfaces): (address: string) => boolean {
  return (address) => {
    const wanted = plainAddress(address);
    for (const entries of Object.values(list())) {
      if (entries?.some((entry) => plainAddress(entry.address) === wanted)) return true;
    }
    return false;
  };
}
