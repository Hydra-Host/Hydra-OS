/** Serializes registration-token mints for a zone. Every writer MUST use this key; a second literal lets two unused tokens coexist. */
export const zoneMintLockKey = (zoneId: string): string => `zone_mint:${zoneId}`;
