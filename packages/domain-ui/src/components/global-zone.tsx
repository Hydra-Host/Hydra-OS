import { Combobox } from '@repo/ui/components/combobox';
import type { ActiveFilter, FilterFieldConfig } from '@repo/ui/hooks/use-filters';
import { useRouterState } from '@tanstack/react-router';
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';

export interface ZoneOption {
  id: string;
  name: string;
  uuidSuffix?: string | null;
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

// Applies the global zone pill when a listing page loads unless the URL already scopes by zone.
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

function zoneSuffix(zone: ZoneOption): string {
  // Hub ZoneListItemSchema omits uuidSuffix; mirror the server's id.slice(-5) rule (apps/api/src/zones/zone.record.ts).
  return zone.uuidSuffix ?? zone.id.slice(-5);
}

function zonePickerItemLabel(zone: ZoneOption): string {
  return `[${zoneSuffix(zone)}] ${zone.name}`;
}

function matchesZone(_value: string, search: string, keywords: string[] = []): number {
  const text = keywords.join(' ').toLowerCase();
  const words = search
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) return 1;
  return words.every((word) => text.includes(word)) ? 1 : 0;
}

export function GlobalZonePicker() {
  const { zones, zoneId, resolved, setZone } = useGlobalZone();
  const id = useId();
  const options = useMemo(
    () => [
      { value: ALL_ZONES, label: 'All zones' },
      ...[...(zones ?? [])]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((zone) => ({ value: zone.id, label: zonePickerItemLabel(zone) })),
    ],
    [zones],
  );

  return (
    <>
      <label htmlFor={id} className="sr-only">
        Zone
      </label>
      {/* The ! borders beat the unlayered listbox border color of style-modern.css. */}
      <Combobox
        id={id}
        options={options}
        value={zoneId ?? ALL_ZONES}
        setValue={(value) => setZone(value === ALL_ZONES ? null : value)}
        placeholder="All zones"
        searchPlaceholder="Search name or suffix"
        emptyMessage="No zones found."
        filter={matchesZone}
        allowDeselect={false}
        disabled={!resolved}
        triggerClassName="text-text-dim hover:text-text-primary hover:bg-accent/10 !border-border-dim focus:!border-accent h-9 w-28 shrink-0 rounded-md border bg-transparent px-2.5 text-left font-medium transition-colors sm:w-44 [&>span.absolute]:hidden"
        contentClassName="w-72"
      />
    </>
  );
}
