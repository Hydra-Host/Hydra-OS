import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import type { FleetPlanes, ZoneWrite } from '@repo/local-lab-contract';
import {
  applyClassFor,
  isBindAddress,
  isPublicHost,
  LanModeSchema,
  portCollisions,
  strongestApplyClass,
  writableFor,
  type ApplyClass,
  type LanMode,
  type PortListener,
  type RejectedEntry,
  type RestartState,
  type StackPending,
} from '@repo/local-lab-contract';
import { getErrorMessage } from '@repo/utils';
import { z } from 'zod';
import { resolveIfaceCidr, resolveIfaceIp } from '../common/net';
import type { KnobCatalogEntry, KnobProvenance, KnobValue } from '../common/pc-schemas';
import { DevenvEnvPinsEvalSchema, DevenvSeedEvalSchema, parseBoundary } from '../common/pc-schemas';
import { secretDigest } from '../common/redact';
import type { ConfigTree, ConfigTreeEntry, StackKnob } from '../contract';
import { HOSTS, mkPgUrl, primeNixPorts, STACK_SLOT } from '../ports';
import { OP_LEASE_GATE, type OpLeaseGate } from '../runner/op-lease-gate';
import { ZONE_SEED_STEPS } from '../zones/zone-rules';
import {
  pendingClasses,
  pendingPaths,
  readOrAdoptSnapshot,
  writeSnapshot,
  type AppliedSnapshot,
  type OverlayEntries,
} from './applied-snapshot';
import { mergeFleetDraft, type FleetDraft } from './fleet-draft';
import { devenvRoot } from './paths';
import { RenderedConfigService } from './rendered-config.service';
import {
  catalogByPath,
  editablePortsFrom,
  envKnobPath,
  knobsFromCatalog,
  portDefaultsFromCatalog,
  readOnlyPortRows,
  readOnlyPortsFrom,
  servicePortRows,
  STACK_PORTS,
  type EnvPins,
  type StackGroup,
} from './stack-knobs';
import { StackRegistryClient } from './stack-registry-client';

const execFileP = promisify(execFile);

type ZoneMeta = { name: string; index: number; bridges: number };

/** Zones the overlay holds out with `enable = false`. They must be re-emitted on every write or the
 *  next eval brings them back. */
const disabledZoneNames = (fleet: FleetEval | undefined): string[] =>
  Object.entries(fleet?.zones ?? {})
    .filter(([, z]) => z.enable === false)
    .map(([name]) => name)
    .sort();

/** The zone set the base renders byte-identically to the pre-zones output: one zone, index 0, one
 *  bridge, the canonical name. modules/fleet-topology.nix keys `isDefaultSingle` on the same three. */
const isDefaultSingleZoneSet = (zones: ZoneMeta[]): boolean =>
  zones.length === 1 && zones[0].index === 0 && zones[0].bridges === 1 && zones[0].name === 'sim-zone';
/** Every bridge process across every zone, from `devenv eval labBridges` — the naming and per-zone port
 *  math live in modules/spoke.nix, so nothing here re-derives them. */
export type LabBridge = { proc: string; zone: string; replica: number; port: number; grpc: number };

/** The supervised process names that are lab bridges, replicas included, in supervised order. A spoke
 *  sibling that is not a bridge (spoke-watch, the telegrafs) is never selected. */
export function supervisedBridges(supervised: Iterable<string>, bridges: readonly Pick<LabBridge, 'proc'>[]): string[] {
  const procs = new Set(bridges.map((b) => b.proc));
  return [...supervised].filter((name) => procs.has(name));
}

/** Service identity overridable via stack.local.nix; the eval reports the effective values. */
type IdentityCfg = {
  pg: { user: string; password: string; db: string };
  orgId: string;
  redis: { password: string };
  mailpit: { password: string };
};
type OsLayerCfg = { originHost: string; resolvers: string };
/** `expose` is the deprecated boolean overrides.nix still aliases onto `mode`; it round-trips so an
 *  overlay written before the mode existed keeps working. */
type LanCfg = { mode: LanMode; bindAddress: string; publicHost: string; datastoreAuth: boolean; expose: boolean };
type TelemetryCfg = { enable: boolean };

/** What an unseeded mirror knows about the config: nothing. Blank beats a plausible-looking guess at
 *  Nix's defaults, and writes are refused until a seed succeeds anyway. */
const UNSEEDED_IDENTITY: IdentityCfg = {
  pg: { user: '', password: '', db: '' },
  orgId: '',
  redis: { password: '' },
  mailpit: { password: '' },
};
const UNSEEDED_LAN: LanCfg = {
  mode: 'loopback',
  bindAddress: '',
  publicHost: '',
  datastoreAuth: true,
  expose: false,
};
// ASSET_ORIGIN is the lab's own process env (modules/ports.nix mkLabPortEnv), not a copy of a Nix default.
const UNSEEDED_OSLAYER: OsLayerCfg = { originHost: HOSTS.assetOrigin, resolvers: '' };

export type FleetMirror = {
  network: Record<string, unknown>;
  defaults: Record<string, unknown>;
  nodes: Record<string, Record<string, unknown>>;
};

/** A node the overlay holds out with `enable = false`. `baseDeclared` says another file still declares
 *  it, so dropping the tombstone restores the node — the write path refuses that prune. */
export type FleetTombstoneMeta = { name: string; zone: string; baseDeclared: boolean };

export type BareMetalMirror = {
  nics: string[];
  arch: string;
  nodes: Record<string, Record<string, unknown>>;
};

type FleetEvalNode = Record<string, unknown> & { enable?: boolean; index?: number };
type FleetEvalZone = { enable?: boolean; index?: number; bridges?: number; nodes?: Record<string, FleetEvalNode> };
type FleetEvalBareMetal = {
  iface?: string;
  nics?: string[];
  arch?: string;
  nodes?: Record<string, FleetEvalNode>;
};
type FleetEval = {
  network?: Record<string, unknown>;
  defaults?: Record<string, unknown>;
  nodes?: Record<string, FleetEvalNode>;
  zones?: Record<string, FleetEvalZone>;
  baremetal?: FleetEvalBareMetal;
};

/** Must match modules/fleet-topology.nix's global node ordering. */
function flattenFleetNodes(fleet: FleetEval): Record<string, FleetEvalNode> {
  const zones = fleet.zones;
  if (!zones || Object.keys(zones).length === 0) return fleet.nodes ?? {};
  const byZoneIndex = Object.entries(zones)
    .filter(([, z]) => z.enable !== false)
    .sort(([, a], [, b]) => (a.index ?? 0) - (b.index ?? 0));
  const flat: Record<string, FleetEvalNode> = {};
  let ordinal = 0;
  for (const [zoneName, zone] of byZoneIndex) {
    const byNodeIndex = Object.entries(zone.nodes ?? {}).sort(([, a], [, b]) => (a.index ?? 0) - (b.index ?? 0));
    for (const [nodeName, node] of byNodeIndex) {
      flat[nodeName] = { ...node, zone: zoneName, index: ordinal++ };
    }
  }
  return flat;
}

/** `seeded`: the devenv eval succeeded, so this reflects the live config and not bare defaults — writes are refused otherwise.
 *  `fleetOwned`: fleet is only re-emitted on write when the overlay declares one — editing stack config alone must never pin the committed base fleet. */
type Mirror = {
  seeded: boolean;
  hub: Record<string, string>;
  spoke: Record<string, string>;
  counts: { hub: number; spoke: number };
  slot: number;
  slotOwned: boolean;
  identity: IdentityCfg;
  osLayerCache: OsLayerCfg;
  lan: LanCfg;
  telemetry: TelemetryCfg;
  catalog: KnobCatalogEntry[];
  provenance: KnobProvenance[];
  /** Per-path values as of the last eval; the typed fields below overlay anything saved since. */
  values: KnobValue[];
  /** Knob path -> the variable pinning it. A pinned path outranks the overlay, so a write to one is
   *  rejected rather than persisted. */
  envPins: EnvPins;
  portKeys: { editable: string[]; readOnly: string[] };
  ports: Record<string, number>;
  portDefaults: Record<string, number>;
  readOnlyPorts: Record<string, number>;
  bridges: LabBridge[];
  fleet: FleetMirror | null;
  /** The eval's network minus the keys the overlay sets, since the eval reports the override for those. */
  fleetNetworkBase: Record<string, unknown>;
  fleetOwned: boolean;
  fleetAutoStart: boolean;
  baremetal: BareMetalMirror | null;
  baremetalOwned: boolean;
  zonesMeta: ZoneMeta[];
  fleetNodeFiles: Record<string, Record<string, string[]>>;
  zoneCapacity: number;
  zoneFiles: Record<string, string[]>;
  zoneTombstones: string[];
  options: Record<string, string | number | boolean>;
};

/** Hub is pinned to 1: modules/hub.nix probes every replica on the base port, so a replica beyond the
 *  first reports the primary's health and nothing in Nix consumes stackCounts to start one anyway. */
const MAX_HUBS = 1;
const SECRET_MASK = '***';
const MAX_SPOKES = 8;
const SEED_ATTEMPTS = 3;

const clampCount = (v: unknown, max: number): number => {
  const x = Number(v);
  return Number.isInteger(x) && x >= 1 ? Math.min(x, max) : 1;
};

const isPortOverride = (key: string, value: number, defaults: Record<string, number>): boolean =>
  defaults[key] !== value;

const maskSecret = (value: string): string => (value === '' ? '' : SECRET_MASK);

/** An empty password stays empty: masking it would make "unset" and "hidden" read the same. The
 *  overlay keeps the real value, and setStackConfig reads SECRET_MASK back as "unchanged". */
const maskIdentity = (identity: IdentityCfg): IdentityCfg => ({
  ...identity,
  pg: { ...identity.pg, password: maskSecret(identity.pg.password) },
  redis: { password: maskSecret(identity.redis.password) },
  mailpit: { password: maskSecret(identity.mailpit.password) },
});

// ServiceSchema's port is a plain z.number(), which rejects NaN — never let one out of the eval boundary.
const nonNegativeInt = (v: unknown): number => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : 0;
};

/** The one file the control center writes. `labFleetNodeFiles` reports repo-relative paths, so a node
 *  listing only this file is declared nowhere else. */
const OVERLAY_FILE = 'stack.local.nix';

/** A save lands before the reseed that reports its provenance, so the seeded file list is patched by
 *  basename: the real eval names the overlay repo-relative, a fixture names it under devenv/. */
function withOverlayWrite(files: readonly string[], mark: 'set' | 'dropped'): string[] {
  const kept = files.filter((file) => basename(file) !== OVERLAY_FILE);
  return mark === 'set' ? [...kept, OVERLAY_FILE] : kept;
}

/** Whether the overlay line was the only thing above the declared default at the last seed. With no
 *  overlay line the eval value already is the one below it; with a second file that value is unknown. */
function overlayAloneOverrode(entry: KnobCatalogEntry, provenance: Map<string, KnobProvenance>): boolean {
  const keys = [entry.path.slice(entry.path.lastIndexOf('.') + 1), ...entry.alias];
  const overrides = entry.overrideFrom ? provenance.get(entry.overrideFrom) : undefined;
  const files = entry.overrideFrom
    ? keys.flatMap((key) => overrides?.perKey[key] ?? [])
    : (provenance.get(entry.path)?.files ?? []);
  return files.length > 0 && files.every((file) => basename(file) === OVERLAY_FILE);
}

/** The generic option lines the overlay holds, read back from the eval. Without them a restarted control
 *  center would measure those lines as removed and drop them from its next render. */
function overlayOptions(
  catalog: readonly KnobCatalogEntry[],
  values: readonly KnobValue[],
  provenance: readonly KnobProvenance[],
): Record<string, string | number | boolean> {
  const inOverlay = new Set(
    provenance.filter((p) => p.files.some((file) => basename(file) === OVERLAY_FILE)).map((p) => p.path),
  );
  const valueOf = new Map(values.map((v) => [v.path, v.value]));
  const out: Record<string, string | number | boolean> = {};
  for (const { path, overrideFrom } of catalog) {
    if (overrideFrom || !inOverlay.has(path) || RESERVED_OPTION_PREFIXES.some((prefix) => path.startsWith(prefix)))
      continue;
    const value = valueOf.get(path);
    if (value !== null && value !== undefined) out[path] = value;
  }
  return out;
}

/** Every field a stack write can touch, so one pass over the patch can route each path without
 *  rebuilding the mirror per entry. */
type Draft = {
  hub: Record<string, string>;
  spoke: Record<string, string>;
  identity: IdentityCfg;
  osLayerCache: OsLayerCfg;
  lan: LanCfg;
  telemetry: TelemetryCfg;
  ports: Record<string, number>;
  options: Record<string, string | number | boolean>;
};

const draftFrom = (cur: Mirror): Draft => ({
  hub: { ...cur.hub },
  spoke: { ...cur.spoke },
  identity: {
    pg: { ...cur.identity.pg },
    orgId: cur.identity.orgId,
    redis: { ...cur.identity.redis },
    mailpit: { ...cur.identity.mailpit },
  },
  osLayerCache: { ...cur.osLayerCache },
  lan: { ...cur.lan },
  telemetry: { ...cur.telemetry },
  ports: { ...cur.ports },
  options: { ...cur.options },
});

/** Types a submitted string against the kind and the range the catalog declares. Undefined means it
 *  does not coerce, which is a rejection rather than a silent zero or false. */
export function coerceOption(
  entry: Pick<KnobCatalogEntry, 'kind' | 'bounds' | 'choices' | 'overrideFrom'>,
  raw: string,
): string | number | boolean | undefined {
  const { kind, bounds, choices, overrideFrom } = entry;
  if (kind === 'bool') return raw === 'true' ? true : raw === 'false' ? false : undefined;
  // a select on a real option is a Nix enum, and an unlisted value renders a line that fails
  // evaluation. On an env attrset (overrideFrom) the choices are advisory: any string is legal there.
  if (kind === 'select' && !overrideFrom) return choices.includes(raw) ? raw : undefined;
  if (kind === 'number' || kind === 'port') {
    // Number('') is 0, which clears the integer test and any bounds a knob declares
    if (raw === '') return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n)) return undefined;
    if (bounds && (n < bounds.min || n > bounds.max)) return undefined;
    // stricter than unsignedInt16 on purpose: port 0 types fine and binds nothing
    if (kind === 'port' && !(n >= 1 && n <= 65535)) return undefined;
    return n;
  }
  return raw;
}

/** Paths a typed field already owns. The generic option writer must never also hold one, or the same
 *  path would round-trip through two places. */
export const RESERVED_OPTION_PREFIXES: readonly string[] = [
  'stackDefaults.hub.',
  'stackDefaults.spoke.',
  'ports.',
  'identity.',
  'osLayerCache.',
  'lan.',
  'telemetry.enable',
  'stack.slot',
  'stackCounts.',
  'fleet.',
];

const asString = (v: string | number | boolean): string => String(v);

const nixStr = (v: string): string => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$\{/g, '\\${')}"`;

const declaredDefault = (entry: KnobCatalogEntry): string | null =>
  entry.default === null || entry.default === undefined ? null : String(entry.default);

const portLabel = (key: string, byPath: Map<string, KnobCatalogEntry>): string =>
  byPath.get(`ports.${key}`)?.label ?? key;

/** Listeners on this slot a stack save cannot move. A sibling slot's ports are its own state. */
function fixedPortListeners(cur: Mirror, byPath: Map<string, KnobCatalogEntry>): PortListener[] {
  return [
    ...Object.entries(cur.readOnlyPorts).map(([key, port]) => ({ key, label: portLabel(key, byPath), port })),
    ...cur.bridges.flatMap((b) => [
      { key: `${b.proc}.http`, label: `${b.proc} HTTP`, port: b.port },
      { key: `${b.proc}.grpc`, label: `${b.proc} gRPC`, port: b.grpc },
    ]),
  ];
}

/** Routes one coerced value into the draft. False means no writer owns the path. A null reverts:
 *  a typed field falls back to the catalog default, and a generic option loses its line entirely. */
function applyToDraft(
  draft: Draft,
  path: string,
  value: string | number | boolean | null,
  cur: Mirror,
  entry: KnobCatalogEntry,
): boolean {
  const fallback = entry.default === null || entry.default === undefined ? '' : String(entry.default);
  for (const group of ['hub', 'spoke'] as const) {
    const prefix = `stackDefaults.${group}.`;
    if (path.startsWith(prefix)) {
      const key = path.slice(prefix.length);
      if (value === null) delete draft[group][key];
      else draft[group][key] = asString(value);
      return true;
    }
  }
  if (path.startsWith('ports.')) {
    const key = path.slice('ports.'.length);
    if (!cur.portKeys.editable.includes(key)) return false;
    const fallbackPort = cur.portDefaults[key];
    if (value === null) {
      if (fallbackPort === undefined) delete draft.ports[key];
      else draft.ports[key] = fallbackPort;
      return true;
    }
    if (typeof value !== 'number') return false;
    draft.ports[key] = value;
    return true;
  }
  const typed: Record<string, (v: string) => void> = {
    'identity.pg.user': (v) => void (draft.identity.pg.user = v),
    // stackConfig() hands out SECRET_MASK, so a client echoing the field back means "leave it":
    // without this the next save would store the mask itself as the Postgres password.
    'identity.pg.password': (v) => void (v === SECRET_MASK ? undefined : (draft.identity.pg.password = v)),
    'identity.pg.db': (v) => void (draft.identity.pg.db = v),
    'identity.orgId': (v) => void (draft.identity.orgId = v),
    'identity.redis.password': (v) => void (v === SECRET_MASK ? undefined : (draft.identity.redis.password = v)),
    'identity.mailpit.password': (v) => void (v === SECRET_MASK ? undefined : (draft.identity.mailpit.password = v)),
    'osLayerCache.originHost': (v) => void (draft.osLayerCache.originHost = v),
    'osLayerCache.resolvers': (v) => void (draft.osLayerCache.resolvers = v),
    'lan.datastoreAuth': (v) => void (draft.lan.datastoreAuth = v === 'true'),
    'lan.expose': (v) => void (draft.lan.expose = v === 'true'),
    'telemetry.enable': (v) => void (draft.telemetry.enable = v === 'true'),
  };
  // a revert to default skips coerceOption entirely, so the fallback is checked against the enum here
  if (path === 'lan.mode') {
    const parsed = LanModeSchema.safeParse(value === null ? fallback : asString(value));
    if (!parsed.success) return false;
    draft.lan.mode = parsed.data;
    return true;
  }
  // Both reach shell exec strings, so an unvalidated string here is command execution as the stack
  // owner; only the bind address reaches a socket, which is why it refuses a name.
  if (path === 'lan.bindAddress') {
    const next = value === null ? fallback : asString(value);
    if (!isBindAddress(next)) return false;
    draft.lan.bindAddress = next;
    return true;
  }
  if (path === 'lan.publicHost') {
    const next = value === null ? fallback : asString(value);
    if (!isPublicHost(next)) return false;
    draft.lan.publicHost = next;
    return true;
  }
  // requirepass takes a whole redis.conf line, so a newline here appends a directive; whitespace
  // splits the one it is on. Neither ever appears in a legitimate password.
  if (SHAPED_SECRET_PATHS.has(path)) {
    const next = value === null ? fallback : asString(value);
    if (next !== SECRET_MASK && !isCredentialSafe(next)) return false;
  }
  const write = typed[path];
  if (write) {
    write(value === null ? fallback : asString(value));
    return true;
  }
  if (RESERVED_OPTION_PREFIXES.some((prefix) => path.startsWith(prefix))) return false;
  if (value === null) delete draft.options[path];
  else draft.options[path] = value;
  return true;
}

/** No control character or whitespace: those are the characters that turn a value spliced into a
 *  config line or a shell word into a second instruction. */
const isCredentialSafe = (v: string): boolean => !/[\s\p{Cc}]/u.test(v);

/** Every secret ports.nix guards with `safeSecret`, so the write boundary refuses exactly what the
 *  Nix layer would refuse rather than letting the operator save an overlay that cannot evaluate. */
const SHAPED_SECRET_PATHS = new Set(['identity.pg.password', 'identity.redis.password', 'identity.mailpit.password']);

// both land unescaped in DATABASE_URL, where a ':' or '/' changes what the url means, so they keep
// the Postgres identifier charset and length
const PG_IDENTIFIER_PATHS = new Set(['identity.pg.user', 'identity.pg.db']);
const PG_IDENTIFIER_RE = /^[A-Za-z0-9_]{1,63}$/;
const isUuid = (v: string): boolean => z.string().uuid().safeParse(v).success;

/** Why the value is refused, or null when its shape is fine. Reported as the `not-coercible` detail,
 *  so the operator reads the constraint rather than getting a stack that will not evaluate. */
function shapeRefusal(path: string, value: string): string | null {
  if (path === 'lan.bindAddress' && !isBindAddress(value)) return 'ip address';
  if (path === 'lan.publicHost' && !isPublicHost(value)) return 'ip address or hostname';
  if (SHAPED_SECRET_PATHS.has(path)) {
    if (value !== SECRET_MASK && !isCredentialSafe(value)) return 'password without whitespace or control characters';
  }
  if (PG_IDENTIFIER_PATHS.has(path) && !PG_IDENTIFIER_RE.test(value)) return 'letters, digits and underscores, 1-63';
  if (path === 'identity.orgId' && !isUuid(value)) return 'uuid';
  return null;
}

/** Comparison-only fingerprints, so an overridden secret is detectable without either value reaching
 *  the client. */
const digestPair = (value: string | null, fallback: string | null) => ({
  valueDigest: secretDigest(value ?? ''),
  defaultDigest: secretDigest(fallback ?? ''),
});

/** Null means the two cannot be told apart. It happens for a secret with nothing on either side: an
 *  unset secret and one the server could not read look identical, and reporting `false` would lie. */
function overriddenOf(secret: boolean, value: string | null, fallback: string | null): boolean | null {
  if (!secret) return value !== fallback;
  const { valueDigest, defaultDigest } = digestPair(value, fallback);
  if (!valueDigest && !defaultDigest) return null;
  return valueDigest !== defaultDigest;
}

function emptyMirror(): Mirror {
  return {
    seeded: false,
    hub: {},
    spoke: {},
    counts: { hub: 1, spoke: 1 },
    slot: STACK_SLOT,
    slotOwned: false,
    identity: UNSEEDED_IDENTITY,
    osLayerCache: UNSEEDED_OSLAYER,
    lan: UNSEEDED_LAN,
    telemetry: { enable: false },
    catalog: [],
    provenance: [],
    values: [],
    envPins: {},
    portKeys: { editable: [], readOnly: [] },
    ports: {},
    portDefaults: {},
    readOnlyPorts: {},
    bridges: [],
    fleet: null,
    fleetNetworkBase: {},
    fleetNodeFiles: {},
    zoneCapacity: 0,
    zoneFiles: {},
    zoneTombstones: [],
    options: {},
    fleetOwned: false,
    fleetAutoStart: true,
    baremetal: null,
    baremetalOwned: false,
    zonesMeta: [],
  };
}

@Injectable()
export class OverlayStoreService implements OnModuleInit {
  private readonly log = new Logger(OverlayStoreService.name);

  private readonly devenvRoot = devenvRoot();

  private mirror: Mirror | null = null;

  private seedInFlight: Promise<void> | null = null;

  private seededMtimeMs: number | null = null;

  private telemetryHook?: () => void;

  constructor(
    private readonly rendered: RenderedConfigService,
    @Inject(OP_LEASE_GATE) private readonly leaseGate: OpLeaseGate,
    private readonly registry: StackRegistryClient = new StackRegistryClient(),
  ) {}

  onModuleInit(): void {
    this.warnOnAbandonedOverlay();
    void this.reseed();
  }

  /** Re-runs the seed eval so a boot-time devenv failure isn't permanent; concurrent callers share the run. */
  reseed(): Promise<void> {
    this.seedInFlight ??= this.seedMirror().finally(() => {
      this.seedInFlight = null;
    });
    return this.seedInFlight;
  }

  /** Classes whose overlay paths differ from what the last apply of that class read. */
  pendingClasses(): ApplyClass[] {
    return this.current().seeded ? pendingClasses(this.overlayEntries(), this.appliedSnapshot()) : [];
  }

  /** The overlay paths those classes differ on. */
  pendingPaths(): string[] {
    return this.current().seeded ? pendingPaths(this.overlayEntries(), this.appliedSnapshot()) : [];
  }

  private appliedSnapshot(): AppliedSnapshot {
    return readOrAdoptSnapshot(this.overlayEntries(), (e) =>
      this.log.warn(`could not write the adopted applied snapshot: ${getErrorMessage(e)}`),
    );
  }

  /** Records `classes` as applied from `captured`: the overlay as it stood when the op began, so a save
   *  landing mid-apply stays pending. Best-effort, because a lost record only leaves a row pending. */
  recordApplied(classes: readonly ApplyClass[], runId: string, captured = this.overlayEntries()): void {
    try {
      writeSnapshot(classes, captured, runId);
    } catch (e) {
      this.log.warn(`could not record ${classes.join(', ')} as applied by ${runId}: ${getErrorMessage(e)}`);
    }
  }

  slot(): number {
    return this.current().slot;
  }

  /** The slot the host registry holds for this checkout, which the running stack sits on. */
  heldSlot(): number {
    return this.registry.slotOf(this.devenvRoot) ?? STACK_SLOT;
  }

  registerTelemetryApplyHook(hook: () => void): void {
    // RedeployService registers this at construction; a DI edge back would re-create the overlay↔redeploy cycle.
    this.telemetryHook = hook;
  }

  telemetryEnabled(): boolean {
    return this.current().telemetry.enable;
  }

  /** Nodes the overlay holds out with `enable = false`. An unknown or empty file list reads as
   *  base-declared: a refused prune is recoverable, a silently restored node is not. */
  fleetTombstones(): FleetTombstoneMeta[] {
    const cur = this.current();
    const firstZone = [...cur.zonesMeta].sort((a, b) => a.index - b.index)[0]?.name ?? 'sim-zone';
    return Object.entries(cur.fleet?.nodes ?? {})
      .filter(([, spec]) => spec.enable === false)
      .map(([name, spec]) => {
        const zone = typeof spec.zone === 'string' && spec.zone ? spec.zone : firstZone;
        const files = cur.fleetNodeFiles[zone]?.[name];
        const declaredElsewhere = (files ?? []).filter((f) => f !== OVERLAY_FILE);
        return { name, zone, baseDeclared: files === undefined || declaredElsewhere.length > 0 };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  zonesMeta(): ZoneMeta[] {
    return this.current().zonesMeta;
  }

  zoneFiles(): Record<string, string[]> {
    return this.current().zoneFiles;
  }

  zoneCapacity(): number {
    return this.current().zoneCapacity;
  }

  isSeeded(): boolean {
    return this.current().seeded;
  }

  /** Enabled node names per zone, from the mirror rather than a second flatten. */
  fleetNodesByZone(): Record<string, string[]> {
    return this.nodesByZone(this.current().fleet?.nodes ?? {});
  }

  /** Saved bare-metal machines per zone, with the same first-zone default the vm roster gets. */
  baremetalNodesByZone(): Record<string, string[]> {
    return this.nodesByZone(this.current().baremetal?.nodes ?? {});
  }

  private nodesByZone(nodes: Record<string, Record<string, unknown>>): Record<string, string[]> {
    const cur = this.current();
    const firstZone = [...cur.zonesMeta].sort((a, b) => a.index - b.index)[0]?.name ?? 'sim-zone';
    const out: Record<string, string[]> = {};
    for (const zone of cur.zonesMeta) out[zone.name] = [];
    for (const [name, spec] of Object.entries(nodes)) {
      if (spec.enable === false) continue;
      const zone = typeof spec.zone === 'string' && spec.zone ? spec.zone : firstZone;
      out[zone] = [...(out[zone] ?? []), name];
    }
    return out;
  }

  /** Replaces the declared zone set. A zone another file declares is tombstoned rather than dropped,
   *  because dropping its key lets the base declaration come back. */
  setZonesConfig(input: { zones: ZoneWrite[]; nodeZones: Record<string, string> }, leaseOwner?: string): void {
    this.leaseGate.assertStackFree('zones config write', leaseOwner);
    const cur = this.writableMirror();
    const desired = new Set(input.zones.map((z) => z.name));
    const removed = cur.zonesMeta.filter((z) => !desired.has(z.name)).map((z) => z.name);
    const tombstones = [
      ...cur.zoneTombstones.filter((name) => !desired.has(name)),
      ...removed.filter((name) => (cur.zoneFiles[name] ?? []).some((file) => file !== OVERLAY_FILE)),
    ];
    const nodes: Record<string, Record<string, unknown>> = {};
    for (const [name, spec] of Object.entries(cur.fleet?.nodes ?? {})) {
      const zone = input.nodeZones[name];
      nodes[name] = zone === undefined ? spec : { ...spec, zone };
    }
    this.mirror = {
      ...cur,
      zonesMeta: [...input.zones].sort((a, b) => a.index - b.index),
      zoneTombstones: [...new Set(tombstones)].sort(),
      fleet: cur.fleet ? { ...cur.fleet, nodes } : cur.fleet,
      fleetOwned: true,
    };
    this.writeOverlay();
  }

  labBridges(): LabBridge[] {
    return this.current().bridges;
  }

  private async seedMirror(): Promise<void> {
    for (let attempt = 0; attempt < SEED_ATTEMPTS; attempt += 1) if (await this.seedOnce()) return;
    // the mirror already holds what the writes put on disk; only the eval-derived half is behind
    this.provenanceStale = true;
    this.log.warn(
      `stack.local.nix changed during ${SEED_ATTEMPTS} seed evals in a row, so a write overtook each one; keeping the current mirror until the next read`,
    );
  }

  /** False when the overlay changed while the eval ran: adopting that result would put back what the write replaced. */
  private async seedOnce(): Promise<boolean> {
    // reseed() is single-flight, so a write after this point is one the eval may never have seen
    const seedSeq = this.writeSeq;
    const overlayWrites = this.overlayWrites;
    const mtimeMs = this.overlayMtimeMs();
    try {
      const { stdout } = await execFileP(
        'devenv',
        [
          ...(this.seedRefreshEval ? ['--refresh-eval-cache'] : []),
          'eval',
          'stack.slot',
          'stackOverrides',
          'stackCounts',
          'configModel',
          'portGroups',
          'labBridges',
          'identity',
          'osLayerCache',
          'lan',
          'telemetry',
          'ports',
          'fleet',
          'labFleetNodeFiles',
          'labZoneCapacity',
          'labZoneFiles',
        ],
        {
          cwd: this.devenvRoot,
          timeout: 120_000,
        },
      );
      const j = parseBoundary(DevenvSeedEvalSchema, JSON.parse(stdout), 'devenv seed eval');
      const so = j.stackOverrides ?? {};
      const sc = j.stackCounts ?? {};
      const identity: IdentityCfg = {
        pg: {
          user: j.identity?.pg?.user ?? '',
          password: j.identity?.pg?.password ?? '',
          db: j.identity?.pg?.db ?? '',
        },
        orgId: j.identity?.orgId ?? '',
        redis: { password: j.identity?.redis?.password ?? '' },
        mailpit: { password: j.identity?.mailpit?.password ?? '' },
      };
      const osLayerCache: OsLayerCfg = {
        originHost: j.osLayerCache?.originHost ?? HOSTS.assetOrigin,
        resolvers: j.osLayerCache?.resolvers ?? '',
      };
      const expose = j.lan?.expose ?? false;
      const lan: LanCfg = {
        // an eval from a checkout predating lan.mode reports only the boolean, and overrides.nix
        // aliases true onto "direct" — mirror that rather than reading such a stack as loopback
        mode: LanModeSchema.safeParse(j.lan?.mode).data ?? (expose ? 'direct' : 'loopback'),
        bindAddress: j.lan?.bindAddress ?? '',
        publicHost: j.lan?.publicHost ?? '',
        datastoreAuth: j.lan?.datastoreAuth ?? true,
        expose,
      };
      const telemetry: TelemetryCfg = { enable: j.telemetry?.enable ?? false };
      const catalog = j.configModel?.catalog ?? [];
      const provenance = j.configModel?.provenance ?? [];
      const values = j.configModel?.values ?? [];
      const envPins = await this.seedEnvPins();
      const portKeys = { editable: j.portGroups?.editable ?? [], readOnly: j.portGroups?.readOnly ?? [] };
      const ports = editablePortsFrom(j.ports, portKeys.editable);
      const portDefaults = portDefaultsFromCatalog(catalog);
      const primed = primeNixPorts(j.ports ?? {});
      if (primed.skipped.length > 0) {
        this.log.warn(`ports eval reported unusable values, keeping the bootstrap port: ${primed.skipped.join(', ')}`);
      }
      const readOnlyPorts = readOnlyPortsFrom(j.ports, portKeys.readOnly);
      const bridges: LabBridge[] = (j.labBridges ?? []).flatMap((b) =>
        b.proc
          ? [
              {
                proc: b.proc,
                zone: b.zone ?? '',
                replica: nonNegativeInt(b.replica),
                port: nonNegativeInt(b.port),
                grpc: nonNegativeInt(b.grpc),
              },
            ]
          : [],
      );
      const fleet: FleetMirror | null = j.fleet
        ? { network: j.fleet.network ?? {}, defaults: j.fleet.defaults ?? {}, nodes: flattenFleetNodes(j.fleet) }
        : null;
      const overlayNetwork = this.overlayNetworkKeys();
      const fleetNetworkBase = Object.fromEntries(
        Object.entries(j.fleet?.network ?? {}).filter(([key]) => !overlayNetwork.has(key)),
      );
      const fleetAutoStart = j.fleet?.autoStart ?? true;
      const bm = j.fleet?.baremetal;
      const baremetal: BareMetalMirror | null = bm
        ? {
            nics: Array.isArray(bm.nics) ? bm.nics : bm.iface ? [bm.iface] : [],
            arch: typeof bm.arch === 'string' ? bm.arch : 'amd64',
            nodes: Object.fromEntries(
              Object.entries(bm.nodes ?? {})
                .filter(([, n]) => n.enable !== false)
                .map(([name, n]) => {
                  const { enable, index, ...spec } = n;
                  void enable;
                  void index;
                  return [name, spec];
                }),
            ),
          }
        : null;
      const zonesMeta: ZoneMeta[] = j.fleet?.zones
        ? Object.entries(j.fleet.zones)
            .filter(([, z]) => z.enable !== false)
            .map(([name, z]) => ({
              name,
              index: z.index ?? 0,
              bridges: Math.max(1, Number(z.bridges ?? 1)),
            }))
        : [];
      if (this.overlayWrites !== overlayWrites || this.overlayMtimeMs() !== mtimeMs) {
        this.seedRefreshEval = true;
        return false;
      }
      this.seedRefreshEval = false;
      this.mirror = {
        seeded: true,
        hub: so.hub ?? {},
        spoke: so.spoke ?? {},
        counts: { hub: clampCount(sc.hub, MAX_HUBS), spoke: clampCount(sc.spoke, MAX_SPOKES) },
        slot: j['stack.slot'] ?? STACK_SLOT,
        slotOwned: this.overlayHasSlot(),
        identity,
        osLayerCache,
        lan,
        telemetry,
        catalog,
        provenance,
        values,
        envPins,
        portKeys,
        ports,
        portDefaults,
        readOnlyPorts,
        bridges,
        fleet,
        fleetNetworkBase,
        fleetOwned: this.overlayHasFleet(),
        fleetAutoStart,
        baremetal,
        baremetalOwned: this.overlayHasBaremetal(),
        zonesMeta,
        fleetNodeFiles: j.labFleetNodeFiles ?? {},
        zoneCapacity: j.labZoneCapacity ?? 0,
        zoneFiles: j.labZoneFiles ?? {},
        zoneTombstones: disabledZoneNames(j.fleet),
        options: overlayOptions(catalog, values, provenance),
      };
      this.seededMtimeMs = this.overlayMtimeMs();
      // the baseline is taken now, so a destructive save made before the first read still reads as pending
      this.appliedSnapshot();
      for (const [path, mark] of this.writtenSinceSeed) if (mark.seq <= seedSeq) this.writtenSinceSeed.delete(path);
      this.log.log(
        `seeded stack overrides (hub=${Object.keys(this.mirror.hub).length} spoke=${Object.keys(this.mirror.spoke).length} knobs; catalog=${catalog.length}; pins=${Object.keys(envPins).length}; pg user=${identity.pg.user}; bridges=${bridges.length}; fleet nodes=${Object.keys(fleet?.nodes ?? {}).length})`,
      );
    } catch (e) {
      // an earlier success keeps its values for reads, but fleetOwned/baremetalOwned were derived from
      // a disk read at that time — writing from a stale pair can drop an overlay block the file now has
      if (this.mirror) this.mirror = { ...this.mirror, seeded: false };
      this.log.warn(
        `devenv eval stackOverrides failed; serving the last mirror, writes refused: ${getErrorMessage(e)}`,
      );
    }
    return true;
  }

  /** Read on its own: modules/env-pins.nix may not be in this checkout, and a missing module means no
   *  pin exists to protect — folding it into the seed eval would fail the whole seed instead. */
  private async seedEnvPins(): Promise<EnvPins> {
    try {
      const { stdout } = await execFileP('devenv', ['eval', 'envPins'], {
        cwd: this.devenvRoot,
        timeout: 120_000,
      });
      const raw = parseBoundary(DevenvEnvPinsEvalSchema, JSON.parse(stdout), 'devenv envPins eval').envPins;
      return Object.fromEntries((raw ?? []).map((pin) => [pin.path, pin.var]));
    } catch (e) {
      const message = getErrorMessage(e);
      const log = /envPins.*not found/.test(message) ? this.log.debug : this.log.warn;
      log.call(this.log, `no env pins read, treating every knob as unpinned: ${message}`);
      return {};
    }
  }

  originHost(): string {
    return this.current().osLayerCache.originHost;
  }

  private provenanceStale = false;
  private writtenSinceSeed = new Map<string, { mark: 'set' | 'dropped'; seq: number }>();
  private writeSeq = 0;
  private overlayWrites = 0;
  // devenv caches an overtaken eval's result against the file the write left, so the next eval must bypass the cache
  private seedRefreshEval = false;

  private current(): Mirror {
    return this.mirror ?? emptyMirror();
  }

  /** Writes rebuild stack.local.nix from the mirror alone, so an unseeded one would erase the fleet
   *  topology and port overrides already in the file. Kicks off a retry so a later save can succeed. */
  private writableMirror(): Mirror {
    const m = this.current();
    if (!m.seeded) {
      void this.reseed();
      throw new ServiceUnavailableException(
        'stack overlay state is unknown — the devenv eval seed failed, and saving now would wipe the fleet topology and port overrides in stack.local.nix. Fix the devenv eval and retry.',
      );
    }
    // reseed() is async and writes are not, so a moved file can only be refused here: rebuilding from
    // the mirror would re-render an edited-away or deleted override as if the operator never touched it.
    if (this.overlayMtimeMs() !== this.seededMtimeMs) {
      void this.reseed();
      throw new ServiceUnavailableException(
        'stack.local.nix changed on disk since it was last read, so saving now would rebuild it from overrides that file no longer has. It is being re-read — retry the save.',
      );
    }
    return m;
  }

  /** Recovery: every other write rebuilds from the mirror, which an unseeded one cannot do, so a removal
   *  is the only write still reachable. One-line assignments only — a half-removed block orphans its body. */
  private dropOverlayLines(paths: string[]): { applied: string[]; rejected: RejectedEntry[] } {
    const path = this.overlayPath();
    if (!existsSync(path)) {
      throw new ServiceUnavailableException(
        'there is no stack.local.nix to recover from — the devenv eval is failing for another reason.',
      );
    }
    const before = readFileSync(path, 'utf8');
    const applied: string[] = [];
    const rejected: RejectedEntry[] = [];
    let text = before;
    for (const p of paths) {
      const line = new RegExp(`^ {2}${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} = [^\n]*;[ \t]*\n`, 'm');
      if (!line.test(text)) {
        rejected.push({ path: p, reason: 'no-overlay-line' });
        continue;
      }
      text = text.replace(line, '');
      applied.push(p);
    }
    if (applied.length > 0) {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, text);
      renameSync(tmp, path);
      this.overlayWrites += 1;
      this.rendered.invalidateRenderedConfig();
      this.rendered.armRefreshEval();
      this.log.warn(`recovered stack.local.nix by dropping ${applied.join(', ')} — the mirror was unseeded`);
      void this.reseed();
    }
    return { applied: applied.sort(), rejected: rejected.sort((a, b) => a.path.localeCompare(b.path)) };
  }

  private overlayPath(): string {
    return join(this.devenvRoot, OVERLAY_FILE);
  }

  /** Before the root was corrected, a standalone lab wrote the overlay a level down, where devenv never
   *  read it. Copying it up would silently activate settings that never applied, so only warn. */
  private warnOnAbandonedOverlay(): void {
    const abandoned = join(this.devenvRoot, 'devenv', 'stack.local.nix');
    if (!existsSync(abandoned)) return;
    this.log.warn(
      `ignoring a stale overlay at ${abandoned} — devenv never evaluated it; copy it onto ${this.overlayPath()} to adopt those settings`,
    );
  }

  /** Enumerates the topology keys rather than any `fleet.*`: a hand-written `fleet.autoStart` line is not a
   *  topology declaration, and matching it would let a plain stack save claim the committed base fleet. */
  private overlayHasFleet(): boolean {
    try {
      return (
        existsSync(this.overlayPath()) &&
        /(^|\n)\s*fleet\.(zones|nodes|defaults|baremetal)\b/.test(readFileSync(this.overlayPath(), 'utf8'))
      );
    } catch {
      return false;
    }
  }

  private overlayNetworkKeys(): Set<string> {
    try {
      if (!existsSync(this.overlayPath())) return new Set();
      const text = readFileSync(this.overlayPath(), 'utf8');
      return new Set([...text.matchAll(/(?:^|\n)\s*fleet\.network\.(\w+)\s*=/g)].map((m) => m[1]));
    } catch {
      return new Set();
    }
  }

  private overlayHasBaremetal(): boolean {
    try {
      return (
        existsSync(this.overlayPath()) && /(^|\n)\s*fleet\.baremetal/.test(readFileSync(this.overlayPath(), 'utf8'))
      );
    } catch {
      return false;
    }
  }

  private overlayHasSlot(): boolean {
    try {
      return existsSync(this.overlayPath()) && /(^|\n)\s*stack\.slot\b/.test(readFileSync(this.overlayPath(), 'utf8'));
    } catch {
      return false;
    }
  }

  fleetConfig(): FleetMirror | null {
    return this.current().fleet;
  }

  fleetCustomized(): boolean {
    return this.current().fleetOwned;
  }

  planes(): FleetPlanes {
    const cur = this.current();
    const vmNodes = Object.values(cur.fleet?.nodes ?? {}).filter((n) => n.enable !== false);
    return { vm: vmNodes.length > 0, baremetal: Object.keys(cur.baremetal?.nodes ?? {}).length > 0 };
  }

  baremetalConfig(): BareMetalMirror | null {
    return this.current().baremetal;
  }

  fleetZones(): string[] {
    const cur = this.current();
    const byIndex = [...cur.zonesMeta].sort((a, b) => a.index - b.index).map((z) => z.name);
    if (byIndex.length > 0) return byIndex;
    const fromNodes = [
      ...new Set(
        Object.values(cur.fleet?.nodes ?? {})
          .map((n) => (n as { zone?: unknown }).zone)
          .filter((z): z is string => typeof z === 'string' && !!z),
      ),
    ];
    return fromNodes.length > 0 ? fromNodes : ['sim-zone'];
  }

  private overrides(): {
    hub: Record<string, string>;
    spoke: Record<string, string>;
  } {
    const { hub, spoke } = this.current();
    return { hub, spoke };
  }

  counts(): { hub: number; spoke: number } {
    return this.current().counts;
  }

  /** The panel polls this while unseeded, so the read is the only recovery trigger a blocked save leaves —
   *  reseed() is single-flight and a later poll observes the recovered mirror. */
  stackConfig() {
    const cur = this.current();
    if (!cur.seeded) void this.reseed();
    else this.reseedIfOverlayMoved();
    const { seeded, identity, osLayerCache, lan, telemetry, catalog, envPins, portKeys, ports } = cur;
    const byPath = catalogByPath(catalog);
    // Same resolver the config tree reads, so the two surfaces cannot report different values.
    const fillDynamic =
      (group: StackGroup) =>
      (k: StackKnob): StackKnob => {
        const value = this.derivedValue(envKnobPath(group, k.env), cur);
        return value === undefined ? k : { ...k, default: value, source: 'derived' };
      };
    return {
      seeded,
      slot: cur.slot,
      knobs: {
        hub: knobsFromCatalog('hub', catalog, envPins).map(fillDynamic('hub')),
        spoke: knobsFromCatalog('spoke', catalog, envPins).map(fillDynamic('spoke')),
      },
      topology: { zones: cur.zonesMeta.length, bridges: cur.bridges.length },
      ports: STACK_PORTS,
      servicePorts: [
        ...servicePortRows(portKeys.editable, ports, false, byPath),
        ...readOnlyPortRows(portKeys.readOnly, cur.readOnlyPorts, byPath),
      ],
      values: this.overrides(),
      identity: maskIdentity(identity),
      osLayerCache,
      lan,
      telemetry,
    };
  }

  /** Computed here, not read from Nix. Keyed by canonical path so the stack editor and the config
   *  tree cannot resolve the same knob differently. */
  private derivedValue(path: string, cur: Mirror): string | undefined {
    if (path === envKnobPath('hub', 'HUB_REPO_PATH')) return process.env.HUB_REPO_PATH || undefined;
    if (path === envKnobPath('hub', 'DATABASE_URL')) {
      const { pg } = cur.identity;
      return pg.user && pg.db ? mkPgUrl(pg, cur.ports.postgres) : undefined;
    }
    if (path === envKnobPath('spoke', 'DISCOVERY_BASE_URL')) {
      const host = cur.osLayerCache.originHost;
      return host ? `https://${host}/brokkr-live` : undefined;
    }
    return undefined;
  }

  /** Weakest first: the last eval, the mirror's own fields, then derived. The eval layer covers every
   *  catalogued path, so a knob can no longer go missing here and report its default instead. */
  private effectiveValues(cur: Mirror, provenance: Map<string, KnobProvenance>): Map<string, string | null> {
    const values = new Map<string, string | null>();
    for (const { path, value } of cur.values) {
      values.set(path, value === null || value === undefined ? null : String(value));
    }
    // the eval layer still holds the line a save dropped, and no mirror field covers an env knob or an option
    const byPath = catalogByPath(cur.catalog);
    for (const [path, written] of this.writtenSinceSeed) {
      const entry = byPath.get(path);
      if (written.mark === 'dropped' && entry && overlayAloneOverrode(entry, provenance)) {
        values.set(path, declaredDefault(entry));
      }
    }
    const tracked: [string, string][] = [
      ['stack.slot', String(cur.slot)],
      ['stackCounts.hub', String(cur.counts.hub)],
      ['stackCounts.spoke', String(cur.counts.spoke)],
      ['identity.pg.user', cur.identity.pg.user],
      ['identity.pg.password', cur.identity.pg.password],
      ['identity.pg.db', cur.identity.pg.db],
      ['identity.orgId', cur.identity.orgId],
      ['identity.redis.password', cur.identity.redis.password],
      ['identity.mailpit.password', cur.identity.mailpit.password],
      ['osLayerCache.originHost', cur.osLayerCache.originHost],
      ['osLayerCache.resolvers', cur.osLayerCache.resolvers],
      ['lan.mode', cur.lan.mode],
      ['lan.bindAddress', cur.lan.bindAddress],
      ['lan.publicHost', cur.lan.publicHost],
      ['lan.datastoreAuth', String(cur.lan.datastoreAuth)],
      ['lan.expose', String(cur.lan.expose)],
      ['telemetry.enable', String(cur.telemetry.enable)],
      ['fleet.autoStart', String(cur.fleetAutoStart)],
    ];
    for (const [key, value] of tracked) values.set(key, value);
    for (const [key, port] of Object.entries(cur.ports)) values.set(`ports.${key}`, String(port));
    for (const group of ['hub', 'spoke'] as const) {
      for (const [key, value] of Object.entries(cur[group])) values.set(envKnobPath(group, key), value);
    }
    for (const entry of cur.catalog) {
      const derived = this.derivedValue(entry.path, cur);
      if (derived !== undefined) values.set(entry.path, derived);
    }
    return values;
  }

  /** The module system attributes an env knob's files to the containing attrset, not the key, so a knob
   *  reads both its defaults block and the overrides block it merges with. */
  private definedIn(entry: KnobCatalogEntry, provenance: Map<string, KnobProvenance>): string[] {
    // per-key first: an env knob's own path names the module supplying its default, so returning
    // that early reports every override as a default. containers stay weakest-first for the chip.
    const cut = entry.path.lastIndexOf('.');
    if (cut >= 0) {
      const key = entry.path.slice(cut + 1);
      const containers = [entry.path.slice(0, cut), ...(entry.overrideFrom ? [entry.overrideFrom] : [])];
      const viaKey = [...new Set(containers.flatMap((c) => provenance.get(c)?.perKey[key] ?? []))];
      if (viaKey.length > 0) return viaKey;
    }
    return provenance.get(entry.path)?.files ?? [];
  }

  private definedInSinceSeed(entry: KnobCatalogEntry, provenance: Map<string, KnobProvenance>): string[] {
    const seeded = this.definedIn(entry, provenance);
    const written = this.writtenSinceSeed.get(entry.path);
    return written ? withOverlayWrite(seeded, written.mark) : seeded;
  }

  configTree(): ConfigTree {
    const cur = this.current();
    if (!cur.seeded) void this.reseed();
    else if (this.provenanceStale) {
      this.provenanceStale = false;
      void this.reseed();
    } else this.reseedIfOverlayMoved();
    const provenance = new Map(cur.provenance.map((entry) => [entry.path, entry]));
    const values = this.effectiveValues(cur, provenance);
    const entries: ConfigTreeEntry[] = cur.catalog.map((entry) => {
      const fallback = entry.default === null || entry.default === undefined ? null : String(entry.default);
      const value = values.has(entry.path) ? (values.get(entry.path) ?? null) : fallback;
      const pinnedBy = cur.envPins[entry.path];
      return {
        path: entry.path,
        label: entry.label,
        group: entry.group,
        description: entry.description,
        value: entry.secret ? SECRET_MASK : value,
        default: entry.secret ? SECRET_MASK : fallback,
        overridden: overriddenOf(entry.secret, value, fallback),
        writable: writableFor(entry.path, entry.editable),
        kind: entry.kind,
        choices: entry.choices,
        danger: entry.danger,
        applyClass: applyClassFor(entry.path),
        definedIn: this.definedInSinceSeed(entry, provenance),
        secret: entry.secret,
        portable: entry.portable,
        ...(entry.secret ? digestPair(value, fallback) : {}),
        ...(pinnedBy ? { pinnedBy } : {}),
      };
    });
    return { seeded: cur.seeded, entries };
  }

  async setStackConfig(
    cfg: {
      entries: Record<string, string | null>;
      slot?: number;
    },
    leaseOwner?: string,
  ): Promise<{ applied: string[]; rejected: RejectedEntry[] }> {
    this.leaseGate.assertStackFree('stack config write', leaseOwner);
    const touched: string[] = [];
    const rejected: RejectedEntry[] = [];
    const reject = (path: string, reason: RejectedEntry['reason'], detail?: string): void => {
      rejected.push(detail === undefined ? { path, reason } : { path, reason, detail });
    };
    const paths = Object.keys(cfg.entries);
    // a slot move rebases the mirror (fleet/port pins would outrank the new slot's derived defaults), so
    // an entry saved beside it would be lost; refusing keeps the operator's form dirty instead
    if (cfg.slot !== undefined && cfg.slot !== this.current().slot) {
      if (paths.length > 0) {
        throw new ConflictException(
          `a slot move resets every override, so it cannot be saved with other changes (${paths.join(', ')}) — save the slot on its own first`,
        );
      }
      await this.setStackSlot(cfg.slot, leaseOwner);
      return { applied: ['stack.slot'], rejected: [] };
    }
    if (!this.current().seeded && paths.length > 0 && paths.every((p) => cfg.entries[p] === null)) {
      return this.dropOverlayLines(paths);
    }
    const cur = this.writableMirror();
    const byPath = catalogByPath(cur.catalog);
    const draft = draftFrom(cur);

    for (const [path, raw] of Object.entries(cfg.entries)) {
      const entry = byPath.get(path);
      if (!entry) {
        reject(path, 'not-catalogued');
        continue;
      }
      // an env pin outranks every overlay line, so persisting a pinned path would answer ok and change nothing
      if (cur.envPins[path] !== undefined) {
        reject(path, 'pinned', cur.envPins[path]);
        continue;
      }
      if (!writableFor(entry.path, entry.editable)) {
        reject(path, 'no-writer');
        continue;
      }
      const coerced = raw === null ? null : coerceOption(entry, raw);
      if (coerced === undefined) {
        reject(path, 'not-coercible', entry.kind);
        continue;
      }
      const shape = coerced === null ? null : shapeRefusal(path, asString(coerced));
      if (shape !== null) {
        reject(path, 'not-coercible', shape);
        continue;
      }
      if (!applyToDraft(draft, path, coerced, cur, entry)) {
        reject(path, 'no-writer');
        continue;
      }
      touched.push(path);
    }

    // a revert can free or take a port another touched key moved onto, so repeat until none collide
    const fixed = fixedPortListeners(cur, byPath);
    for (;;) {
      const proposed = Object.entries(draft.ports).map(([key, port]) => ({ key, label: portLabel(key, byPath), port }));
      const clashes = portCollisions(proposed, fixed);
      const refused = touched.filter((path) => path.startsWith('ports.') && clashes[path.slice('ports.'.length)]);
      if (refused.length === 0) break;
      for (const path of refused) {
        const key = path.slice('ports.'.length);
        reject(path, 'not-coercible', `port ${draft.ports[key]} is already ${clashes[key].label}`);
        const prior = cur.ports[key];
        if (prior === undefined) delete draft.ports[key];
        else draft.ports[key] = prior;
        touched.splice(touched.indexOf(path), 1);
      }
    }

    const telemetryChanged = draft.telemetry.enable !== cur.telemetry.enable;
    this.mirror = {
      ...cur,
      seeded: true,
      hub: draft.hub,
      spoke: draft.spoke,
      identity: draft.identity,
      osLayerCache: draft.osLayerCache,
      lan: draft.lan,
      telemetry: draft.telemetry,
      ports: draft.ports,
      options: draft.options,
    };
    this.writeOverlay();
    // a touched path is applied exactly when the overlay now holds a line for it
    const lines = this.overlayEntries();
    const applied = touched.filter((path) => lines[path] !== undefined);
    for (const path of touched)
      this.writtenSinceSeed.set(path, { mark: lines[path] !== undefined ? 'set' : 'dropped', seq: ++this.writeSeq });
    const portOverrides = Object.entries(draft.ports).filter(([k, v]) => isPortOverride(k, v, cur.portDefaults)).length;
    this.log.log(
      `wrote stack.local.nix (${applied.length} applied, ${rejected.length} rejected; pg user=${draft.identity.pg.user}; port overrides=${portOverrides}; lan.mode=${draft.lan.mode}; lan.bindAddress=${draft.lan.bindAddress || '(any)'}; lan.datastoreAuth=${draft.lan.datastoreAuth}; telemetry.enable=${draft.telemetry.enable})`,
    );
    if (telemetryChanged) {
      if (this.telemetryHook) this.telemetryHook();
      else this.log.warn('telemetry changed but no apply hook is registered — skipping apply');
    }
    return { applied: applied.sort(), rejected: rejected.sort((a, b) => a.path.localeCompare(b.path)) };
  }

  private overlayMtimeMs(): number | null {
    try {
      return statSync(this.overlayPath()).mtimeMs;
    } catch {
      return null;
    }
  }

  /** stack.local.nix is only a projection of the mirror, so a file edited or deleted underneath leaves
   *  reads serving overrides it no longer has, and the next save renders them back onto disk. */
  private reseedIfOverlayMoved(): void {
    if (this.overlayMtimeMs() === this.seededMtimeMs) return;
    void this.reseed();
  }

  /** Pending is measured from the mirror, so an overlay written since the last read is not in it yet.
   *  Names that write and re-reads it rather than serving a clean-looking answer. */
  private unreadOverlayWrite(): string | null {
    const mtime = this.overlayMtimeMs();
    if (!this.current().seeded || mtime === this.seededMtimeMs) return null;
    void this.reseed();
    return mtime === null ? null : new Date(mtime).toISOString();
  }

  /** What is written and still waiting on an apply. An unseeded mirror reports nothing rather than a
   *  guess, and `seeded: false` tells the client why. */
  stackPending(restart: RestartState): StackPending {
    const cur = this.current();
    const snapshot = cur.seeded ? this.appliedSnapshot() : null;
    const entries = this.overlayEntries();
    const classes = cur.seeded ? pendingClasses(entries, snapshot) : [];
    const paths = cur.seeded ? pendingPaths(entries, snapshot) : [];
    return {
      seeded: cur.seeded,
      savedNotApplied: { paths, classes },
      strongestClass: strongestApplyClass(classes),
      rebindArmed: classes.includes('rebind-recreate'),
      restart,
      resetRequired: paths.filter((path) => applyClassFor(path) === 'datastore-reset'),
      unknownSince: this.unreadOverlayWrite(),
      zoneSteps: classes.includes('zone-seed') ? ZONE_SEED_STEPS : [],
    };
  }

  /** Moves the stack to slot `n`: plain-priority fleet/port pins would outrank the new slot's derived
   *  defaults, so the mirror is rebased (both dropped); the slot line then reads as a pending reslot. */
  async setStackSlot(n: number, leaseOwner?: string): Promise<void> {
    this.leaseGate.assertStackFree('stack slot move', leaseOwner);
    const cur = this.writableMirror();
    if (n === cur.slot) return;
    const owner = await this.registry.ownerOfSlot(n);
    if (owner) throw new ConflictException(`slot ${n} already claimed by ${owner}`);
    this.mirror = { ...cur, slot: n, slotOwned: true, fleetOwned: false, baremetalOwned: false, ports: {} };
    this.writeOverlay();
    this.log.log(`wrote stack.local.nix (stack.slot=${n}; fleet + port overrides rebased to the slot's defaults)`);
  }

  setFleetConfig(input: FleetDraft, leaseOwner?: string): RejectedEntry[] {
    this.leaseGate.assertStackFree('fleet config write', leaseOwner);
    const cur = this.writableMirror();
    const { fleet, baremetal, rejected } = mergeFleetDraft(cur, input);
    const baremetalOwned = input.baremetal !== undefined || cur.baremetalOwned;
    // the overlay now declares every node it renders; a node the mirror never held cannot be one the
    // base declares, so it lists only the overlay until the next eval reports the real file set
    const fleetNodeFiles = { ...cur.fleetNodeFiles };
    for (const [name, spec] of Object.entries(fleet.nodes)) {
      const zone = String(spec.zone);
      const files = fleetNodeFiles[zone]?.[name] ?? (cur.fleet?.nodes?.[name] ? undefined : []);
      if (files === undefined || files.includes(OVERLAY_FILE)) continue;
      fleetNodeFiles[zone] = { ...fleetNodeFiles[zone], [name]: [...files, OVERLAY_FILE] };
    }
    this.mirror = { ...cur, fleet, fleetOwned: true, baremetal, baremetalOwned, fleetNodeFiles };
    this.writeOverlay();
    const disabled = Object.values(fleet.nodes).filter((n) => n.enable === false).length;
    this.log.log(
      `wrote stack.local.nix fleet (${input.nodes.length} vm nodes${disabled ? `, ${disabled} disabled` : ''}${
        input.baremetal ? `, ${input.baremetal.nodes.length} bare-metal nodes` : ''
      })`,
    );
    return rejected;
  }

  private writeOverlay(): void {
    if (this.mirror) {
      const path = this.overlayPath();
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, this.renderOverlay(this.mirror));
      renameSync(tmp, path);
      this.overlayWrites += 1;
      this.seededMtimeMs = this.overlayMtimeMs();
      // overlay changed → invalidate so the next read re-evals and no in-flight build caches its
      // pre-overlay result; armRefreshEval below arms the one-shot --refresh-eval-cache.
      this.rendered.invalidateRenderedConfig();
      this.rendered.armRefreshEval();
      // Re-seeding here would let a failed eval mark the mirror unseeded and block the next write,
      // so flag it: until the tree refreshes, an overridden knob still names its declaring module.
      this.provenanceStale = true;
    }
  }

  /** Every one-line override, keyed by canonical path. The render writes these lines and the applied
   *  digest reads them, so a line the file carries is exactly a path pending can name. */
  private scalarLines(m: Mirror): [string, string][] {
    const defaults = catalogByPath(m.catalog);
    const out: [string, string][] = [];
    const scalar = (path: string, value: string, render = nixStr(value)): void => {
      const entry = defaults.get(path);
      if (entry === undefined || value !== declaredDefault(entry)) out.push([path, render]);
    };
    scalar('identity.pg.user', m.identity.pg.user);
    scalar('identity.pg.password', m.identity.pg.password);
    scalar('identity.pg.db', m.identity.pg.db);
    scalar('identity.orgId', m.identity.orgId);
    scalar('identity.redis.password', m.identity.redis.password);
    scalar('identity.mailpit.password', m.identity.mailpit.password);
    scalar('osLayerCache.resolvers', m.osLayerCache.resolvers);
    scalar('lan.mode', m.lan.mode);
    scalar('lan.bindAddress', m.lan.bindAddress);
    scalar('lan.publicHost', m.lan.publicHost);
    scalar('lan.datastoreAuth', String(m.lan.datastoreAuth), String(m.lan.datastoreAuth));
    scalar('lan.expose', String(m.lan.expose), String(m.lan.expose));
    scalar('telemetry.enable', String(m.telemetry.enable), String(m.telemetry.enable));
    // a plain line would outrank the claim script's mkOptionDefault stack.slot.nix — only pin a slot the CC set
    if (m.slotOwned) out.push(['stack.slot', String(m.slot)]);
    if (m.osLayerCache.originHost) scalar('osLayerCache.originHost', m.osLayerCache.originHost);
    for (const [k, v] of Object.entries(m.ports)) {
      if (isPortOverride(k, v, m.portDefaults)) out.push([`ports.${k}`, String(v)]);
    }
    for (const [path, v] of Object.entries(m.options))
      scalar(path, asString(v), typeof v === 'string' ? nixStr(v) : String(v));
    return out;
  }

  /** The fleet network lines that differ from the base, which the render writes and pending reads like
   *  the scalar lines, so a save that leaves the network alone pins and measures none of it. */
  private networkLines(m: Mirror): [string, string][] {
    if (!m.fleetOwned || !m.fleet) return [];
    return Object.entries(m.fleet.network).flatMap(([key, v]): [string, string][] =>
      (typeof v === 'string' || typeof v === 'boolean') && v !== m.fleetNetworkBase[key]
        ? [[`fleet.network.${key}`, typeof v === 'string' ? nixStr(v) : String(v)]]
        : [],
    );
  }

  /** The overlay as pending measures it, the zone set split into roster and indexes. Of the fleet only the
   *  network stays, whose spoke restart the lab records; the engine's applied manifest measures the rest. */
  overlayEntries(): OverlayEntries {
    const m = this.current();
    const entries: OverlayEntries = Object.fromEntries([...this.scalarLines(m), ...this.networkLines(m)]);
    for (const group of ['hub', 'spoke'] as const) {
      for (const [key, value] of Object.entries(m[group])) entries[envKnobPath(group, key)] = value;
    }
    if (m.zonesMeta.length > 0 && !isDefaultSingleZoneSet(m.zonesMeta)) {
      const zones = [...m.zonesMeta].sort((a, b) => a.name.localeCompare(b.name));
      entries['fleet.zones'] = zones.map((z) => `${z.name}:${z.bridges}`).join(',');
      for (const z of zones) entries[`fleet.zones.${z.name}`] = String(z.index);
    }
    return entries;
  }

  private renderOverlay(m: Mirror): string {
    const toNix = (v: unknown, indent: string): string => {
      if (typeof v === 'string') return nixStr(v);
      if (typeof v === 'number' || typeof v === 'boolean') return String(v);
      if (Array.isArray(v)) return `[ ${v.map((x) => toNix(x, indent)).join(' ')} ]`;
      if (v && typeof v === 'object') {
        const entries = Object.entries(v as Record<string, unknown>).filter(
          ([, val]) => val !== null && val !== undefined,
        );
        if (entries.length === 0) return '{ }';
        return `{\n${entries.map(([k, val]) => `${indent}  ${nixStr(k)} = ${toNix(val, indent + '  ')};`).join('\n')}\n${indent}}`;
      }
      return 'null';
    };
    const block = (o: Record<string, string>) =>
      Object.entries(o)
        .map(([k, v]) => `    ${nixStr(k)} = ${nixStr(v)};`)
        .join('\n');
    const lines = [
      '# GENERATED by the control center (apps/local-lab overlay-store.ts) — do not edit by hand.',
      '# Imported by devenv.nix when present; sets stackOverrides/identity + fleet topology.',
      '{ ... }:',
      '{',
      `  stackOverrides.hub = {\n${block(m.hub)}\n  };`,
      `  stackOverrides.spoke = {\n${block(m.spoke)}\n  };`,
      ...this.scalarLines(m).map(([path, render]) => `  ${path} = ${render};`),
    ];
    if (m.fleetOwned && m.fleet) {
      const bmc = (m.fleet.defaults as { bmc?: unknown }).bmc;
      if (bmc && typeof bmc === 'object') lines.push(`  fleet.defaults.bmc = ${toNix(bmc, '  ')};`);
      for (const key of ['cpus', 'memory_mb', 'disk_gb'] as const) {
        const v = m.fleet?.defaults?.[key];
        if (typeof v === 'number' && Number.isFinite(v)) lines.push(`  fleet.defaults.${key} = ${v};`);
      }
      const arch = m.fleet.defaults?.arch;
      if (typeof arch === 'string' && arch) lines.push(`  fleet.defaults.arch = ${nixStr(arch)};`);
      for (const [path, render] of this.networkLines(m)) lines.push(`  ${path} = ${render};`);
      if (!isDefaultSingleZoneSet(m.zonesMeta)) {
        for (const zone of [...m.zonesMeta].sort((a, b) => a.index - b.index)) {
          lines.push(`  fleet.zones.${nixStr(zone.name)}.index = ${zone.index};`);
          lines.push(`  fleet.zones.${nixStr(zone.name)}.bridges = ${zone.bridges};`);
        }
      }
      for (const name of m.zoneTombstones) {
        lines.push(`  fleet.zones.${nixStr(name)}.enable = false;`);
      }
      const firstZone = [...m.zonesMeta].sort((a, b) => a.index - b.index)[0]?.name ?? 'sim-zone';
      const byZone = new Map<string, [string, Record<string, unknown>][]>();
      for (const [name, spec] of Object.entries(m.fleet.nodes)) {
        const z = typeof spec.zone === 'string' && spec.zone ? spec.zone : firstZone;
        if (!byZone.has(z)) byZone.set(z, []);
        byZone.get(z)!.push([name, spec]);
      }
      for (const [zone, entries] of byZone) {
        entries.sort((a, b) => (Number(a[1].index) || 0) - (Number(b[1].index) || 0));
        entries.forEach(([name, spec], i) => {
          const rest = { ...spec };
          delete rest.zone;
          const out = rest.enable === false ? { enable: false } : { ...rest, index: i };
          lines.push(`  fleet.zones.${nixStr(zone)}.nodes.${nixStr(name)} = ${toNix(out, '  ')};`);
        });
      }
    }
    if (m.baremetalOwned && m.baremetal) {
      const iface = m.baremetal.nics[0] ?? '';
      lines.push(`  fleet.baremetal.iface = ${nixStr(iface)};`);
      lines.push(`  fleet.baremetal.ifaceIp = ${nixStr(resolveIfaceIp(iface))};`);
      lines.push(`  fleet.baremetal.arch = ${nixStr(m.baremetal.arch)};`);
      for (const [name, spec] of Object.entries(m.baremetal.nodes)) {
        lines.push(`  fleet.baremetal.nodes.${nixStr(name)} = ${toNix(spec, '  ')};`);
      }
    }
    lines.push('}', '');
    return lines.join('\n');
  }

  hubRepoPathOverride(): string | undefined {
    return this.overrides().hub.HUB_REPO_PATH;
  }

  bmUplink(): { iface: string; ip: string; cidr: string | null } | null {
    if (!this.planes().baremetal) return null;
    const bm = this.baremetalConfig();
    const iface = bm?.nics[0] ?? '';
    if (!iface) return null;
    const nic = resolveIfaceCidr(iface);
    if (!nic?.ip) return null;
    return { iface, ip: nic.ip, cidr: nic.cidr };
  }

  stackSummary(): { counts: { hub: number; spoke: number }; lifecycleWorkerConcurrency: number } {
    const positive = (v: string | null | undefined, fallback: number): number => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    const knobDefault = knobsFromCatalog('spoke', this.current().catalog, {}).find(
      (k) => k.env === 'LIFECYCLE_WORKER_CONCURRENCY',
    )?.default;
    const override = this.overrides().spoke.LIFECYCLE_WORKER_CONCURRENCY;
    return {
      counts: this.counts(),
      lifecycleWorkerConcurrency: positive(override, positive(knobDefault, 1)),
    };
  }
}
