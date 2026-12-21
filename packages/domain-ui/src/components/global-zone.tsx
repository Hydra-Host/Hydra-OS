import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@repo/ui/components/select';
import type { ActiveFilter, FilterFieldConfig } from '@repo/ui/hooks/use-filters';
import { useRouterState } from '@tanstack/react-router';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

export interface ZoneOption {
  id: string;
  name: string;
}

interface GlobalZone {
  /** Undefined while the catalog loads. */
  zones: ZoneOption[] | undefined;
  zoneId: string | null;
  zoneName: string | null;
  /** False while a stored zone waits for the catalog to confirm it. */
  resolved: boolean;
  /** False on routes with path params or a `zoneId` search param: those tables keep their own scope. */
  onListingPage: boolean;
  setZone: (zoneId: string | null) => void;
}

const ZONE_FIELD = 'zone';
const ALL_ZONES = 'all';

const GlobalZoneContext = createContext<GlobalZone | null>(null);

function readStoredZone(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStoredZone(key: string, zoneId: string | null) {
  try {
    if (zoneId === null) localStorage.removeItem(key);
    else localStorage.setItem(key, zoneId);
  } catch {
    // Blocked storage keeps the choice for this page load only.
  }
}

/** The zone every listing page opens filtered by, remembered per browser under `storageKey`. Mount it inside the router. */
export function GlobalZoneProvider({
  storageKey,
  zones,
  children,
}: {
  storageKey: string;
  zones: ZoneOption[] | undefined;
  children: ReactNode;
}) {
  const [stored, setStored] = useState(() => ({ key: storageKey, zoneId: readStoredZone(storageKey) }));
  if (stored.key !== storageKey) setStored({ key: storageKey, zoneId: readStoredZone(storageKey) });
  const storedZoneId = stored.zoneId;
  const zone = storedZoneId ? zones?.find((option) => option.id === storedZoneId) : undefined;
  const isStale = Boolean(storedZoneId && zones && !zone);
  const onListingPage = useRouterState({
    select: (state) => {
      const match = state.matches.at(-1);
      const scopedByZone = match !== undefined && 'zoneId' in match.search && Boolean(match.search.zoneId);
      return Object.keys(match?.params ?? {}).length === 0 && !scopedByZone;
    },
  });

  useEffect(() => {
    if (!isStale) return;
    writeStoredZone(storageKey, null);
    setStored({ key: storageKey, zoneId: null });
  }, [isStale, storageKey]);

  const value = useMemo<GlobalZone>(
    () => ({
      zones,
      zoneId: zone?.id ?? null,
      zoneName: zone?.name ?? null,
      resolved: !storedZoneId || zones !== undefined,
      onListingPage,
      setZone: (zoneId) => {
        writeStoredZone(storageKey, zoneId);
        setStored({ key: storageKey, zoneId });
      },
    }),
    [zones, zone, storedZoneId, storageKey, onListingPage],
  );

  return <GlobalZoneContext.Provider value={value}>{children}</GlobalZoneContext.Provider>;
}

export function useGlobalZone(): GlobalZone {
  const value = useContext(GlobalZoneContext);
  if (!value) throw new Error('useGlobalZone must be used within GlobalZoneProvider');
  return value;
}

/**
 * Puts the global zone pill on a listing page once, when the page is entered, unless the URL already filters by zone.
 * A later picker change replaces the pill.
 */
export function useGlobalZoneFilter(
  filterFields: FilterFieldConfig[] | undefined,
  activeFilters: ActiveFilter[],
  replaceFieldFilter: (field: string, value: string | null) => void,
) {
  const globalZone = useContext(GlobalZoneContext);
  const hasZoneField = filterFields?.some((field) => field.field === ZONE_FIELD) ?? false;
  const urlHasZone = activeFilters.some((filter) => filter.field === ZONE_FIELD);
  const applies = globalZone?.resolved && globalZone.onListingPage && hasZoneField;
  const zoneName = applies ? globalZone.zoneName : undefined;
  // undefined until the page is entered
  const applied = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    if (zoneName === undefined) return;
    const previous = applied.current;
    applied.current = zoneName;
    if (previous === undefined) {
      if (zoneName !== null && !urlHasZone) replaceFieldFilter(ZONE_FIELD, zoneName);
    } else if (previous !== zoneName) {
      replaceFieldFilter(ZONE_FIELD, zoneName);
    }
  }, [zoneName, urlHasZone, replaceFieldFilter]);
}

export function GlobalZonePicker() {
  const { zones, zoneId, resolved, setZone } = useGlobalZone();
  const items = useMemo(
    () => [
      { value: ALL_ZONES, label: 'All zones' },
      ...[...(zones ?? [])]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((zone) => ({ value: zone.id, label: zone.name })),
    ],
    [zones],
  );

  return (
    <Select
      value={zoneId ?? ALL_ZONES}
      onValueChange={(value) => setZone(value === ALL_ZONES ? null : value)}
      items={items}
      disabled={!resolved}
    >
      <SelectTrigger aria-label="Zone" className="h-9 w-28 shrink-0 sm:w-44">
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
