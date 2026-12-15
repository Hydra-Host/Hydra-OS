import type { NavView } from '@hydrahost/plugin-sdk';
import {
  Activity,
  ArrowLeftRight,
  BookOpen,
  Briefcase,
  Cable,
  CircuitBoard,
  Cpu,
  EthernetPort,
  FlaskConical,
  Globe,
  HardDrive,
  Laptop,
  Layers,
  LifeBuoy,
  MapPin,
  Network,
  Paintbrush,
  Plug,
  Puzzle,
  RectangleEllipsis,
  Rocket,
  Route as RouteIcon,
  Rows3,
  Server,
  Snowflake,
  Tag,
  Warehouse,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';

import type { NavLeaf, NavSection } from '@repo/ui/lib/nav';
import {
  ADDRESSING_GROUP_TABS,
  BGP_GROUP_TABS,
  CABLE_GROUP_TABS,
  CIRCUIT_GROUP_TABS,
  DEVICE_MODEL_GROUP_TABS,
  PORT_GROUP_TABS,
  RACK_GROUP_TABS,
  VLAN_GROUP_TABS,
  ZONE_GROUP_TABS,
} from './listing-tabs';
import { DEFAULT_NAV_VIEW } from './nav-view';

export const PINNED_STORAGE_KEY = 'web:pinned-leaves';
export const RECENT_STORAGE_KEY = 'web:recent-leaves';

const OPERATIONS_SUPPLIER_ITEMS: NavLeaf[] = [
  { title: 'Servers', url: '/dcim/servers', icon: Laptop },
  { title: 'Test Runs', url: '/dcim/test-runs', icon: FlaskConical },
];

const PHYSICAL_INFRASTRUCTURE_ITEMS: NavLeaf[] = [
  { title: 'Zones', url: '/dcim/zones', icon: Warehouse, tabs: ZONE_GROUP_TABS },
  { title: 'Racks', url: '/dcim/racks', icon: Rows3, tabs: RACK_GROUP_TABS },
  { title: 'Switches', url: '/dcim/switches', icon: Network },
  { title: 'Routers', url: '/dcim/routers', icon: RouteIcon },
  { title: 'Patch Panels', url: '/dcim/patch-panels', icon: RectangleEllipsis },
  { title: 'PDUs', url: '/dcim/pdus', icon: Zap },
  { title: 'CDUs', url: '/dcim/cdus', icon: Snowflake },
  { title: 'Rack Brushes', url: '/dcim/rack-brushes', icon: Paintbrush },
  { title: 'Device Models', url: '/device-models', icon: Cpu, tabs: DEVICE_MODEL_GROUP_TABS },
  { title: 'Interfaces', url: '/dcim/interfaces', icon: EthernetPort },
  { title: 'Cables', url: '/dcim/cables', icon: Cable, tabs: CABLE_GROUP_TABS },
  { title: 'Ports', url: '/dcim/console-ports', icon: Plug, tabs: PORT_GROUP_TABS },
  { title: 'Tags', url: '/tags', icon: Tag },
];

const NETWORKING_ITEMS: NavLeaf[] = [
  { title: 'IP Addressing', url: '/ipam/prefixes', icon: MapPin, tabs: ADDRESSING_GROUP_TABS },
  { title: 'VLANs', url: '/ipam/vlans', icon: Layers, tabs: VLAN_GROUP_TABS },
  { title: 'BGP', url: '/bgp/sessions', icon: ArrowLeftRight, tabs: BGP_GROUP_TABS },
  { title: 'Circuits', url: '/circuits/circuits', icon: CircuitBoard, tabs: CIRCUIT_GROUP_TABS },
];

const RENTALS_ITEMS: NavLeaf[] = [
  { title: 'Deployments', url: '/deployments', icon: Rocket },
  { title: 'Servers Available', url: '/inventory/categories', icon: Server },
];

export interface AppNavOptions {
  /** Supply-customer orgs are the DC operators; only they see the infrastructure pages. */
  isSupplier: boolean;
  docsUrl: string;
  pluginSections?: NavSection[];
  view?: NavView;
  /** The instance operator and staff get the link to the plugin status page. */
  isOperatorAudience?: boolean;
}

/** Every section is declared in menu order so plugin items land in place; sections left empty are dropped. */
export function buildAppNav({
  isSupplier,
  docsUrl,
  pluginSections = [],
  view = DEFAULT_NAV_VIEW,
  isOperatorAudience = false,
}: AppNavOptions): NavSection[] {
  switch (view) {
    case 'operator':
      return pluginSections.filter((section) => section.items.length > 0);
    case 'tenant':
      break;
    default: {
      const unhandled: never = view;
      return unhandled;
    }
  }
  const host: NavSection[] = [
    { title: 'Operations', icon: Activity, items: isSupplier ? OPERATIONS_SUPPLIER_ITEMS : [] },
    { title: 'Business', icon: Briefcase, items: [] },
    { title: 'Physical Infrastructure', icon: HardDrive, items: isSupplier ? PHYSICAL_INFRASTRUCTURE_ITEMS : [] },
    { title: 'Networking', icon: Globe, items: isSupplier ? NETWORKING_ITEMS : [] },
    { title: 'My Rentals', icon: Server, items: RENTALS_ITEMS },
    {
      title: 'Support & Tools',
      icon: LifeBuoy,
      items: [
        ...(isOperatorAudience ? [{ title: 'Plugins', url: '/plugins', icon: Puzzle }] : []),
        { title: 'Documentation', url: docsUrl, icon: BookOpen, external: true },
      ],
    },
  ];
  return mergeNavSections(host, pluginSections).filter((section) => section.items.length > 0);
}

/** Plugin items land at the end of the host section of the same title. */
export function mergeNavSections(host: NavSection[], plugin: NavSection[]): NavSection[] {
  const merged = [...host];
  for (const extra of plugin) {
    const index = merged.findIndex((section) => section.title.toLowerCase() === extra.title.toLowerCase());
    const existing = merged[index];
    if (!existing) {
      merged.push(extra);
      continue;
    }
    merged[index] = { ...existing, items: [...existing.items, ...extra.items] };
  }
  return merged;
}

export function followInternalNavClick(
  event: {
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    button: number;
    preventDefault: () => void;
  },
  href: string,
  push: (href: string) => void,
): void {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
    return;
  }
  event.preventDefault();
  push(href);
}

// Keyed by URL: re-clicking a popup leaf must not re-navigate the running window —
// a reload would destroy its state (e.g. a booted WebVM).
const navPopups = new Map<string, Window>();

// The popup document claims this Web Lock with `ifAvailable` on load and self-closes if a live
// instance holds it — atomic grant-or-deny, no probe-then-act race; auto-releases on close/crash.
export function navPopupLockName(url: string): string {
  return `nav-popup:${url}`;
}

// Canonical form used for EVERY liveness key (lock, channel messages, registries): the server
// serves popup documents at '/x', '/x/', and '/x.html', so both sides must normalize to match.
function canonicalNavPopupPath(url: string): string {
  return url.replace(/\.html$/, '').replace(/\/+$/, '') || '/';
}

// BroadcastChannel is origin-scoped like the Web Lock, so it crosses the COOP boundary that
// severs window handles — the only way an opener can still talk to a live isolated popup.
type NavPopupMessage = { type: 'opened' | 'closed' | 'pong' | 'focus' | 'ping' | 'announce'; url: string };

function isNavPopupMessage(value: unknown): value is NavPopupMessage {
  if (typeof value !== 'object' || value === null) return false;
  if (!('type' in value) || !('url' in value)) return false;
  return (
    typeof value.url === 'string' &&
    typeof value.type === 'string' &&
    ['opened', 'closed', 'pong', 'focus', 'ping', 'announce'].includes(value.type)
  );
}

// Opener-side liveness registry: lets a re-click send 'focus' to a live isolated window
// instead of spawning a flash window that self-closes on the lock.
const livePopupUrls = new Set<string>();
// Watchdog per focus attempt: a crashed popup (never sent 'closed') stays registered; if a
// 'ping' gets no 'pong' in time, drop it so the next click reopens instead of focusing a ghost.
const stalePopupTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearStaleTimer(url: string): void {
  const timer = stalePopupTimers.get(url);
  if (timer) {
    clearTimeout(timer);
    stalePopupTimers.delete(url);
  }
}

const navPopupChannel: BroadcastChannel | null =
  typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('nav-popup');
if (navPopupChannel) {
  navPopupChannel.addEventListener('message', (event) => {
    if (!isNavPopupMessage(event.data)) return;
    const { type, url } = event.data;
    if (type === 'opened' || type === 'pong') {
      livePopupUrls.add(url);
      clearStaleTimer(url);
    } else if (type === 'closed') {
      livePopupUrls.delete(url);
      clearStaleTimer(url);
    }
  });
  navPopupChannel.postMessage({ type: 'announce', url: '*' });
}

// Awaited by the popup document BEFORE mounting (see webvm-terminal-main.tsx): true = this window
// is the live instance (lock held until close/crash); false = don't boot, window.close().
export function claimNavPopupLock(): Promise<boolean> {
  // A non-isolated document can't run its isolated payload and must not read as "already open";
  // every engine recent enough for cross-origin isolation ships navigator.locks.
  if (!navigator.locks || !window.crossOriginIsolated) return Promise.resolve(true);
  const canonicalPath = canonicalNavPopupPath(window.location.pathname);
  return new Promise((resolve) => {
    void navigator.locks.request(navPopupLockName(canonicalPath), { ifAvailable: true }, (lock) => {
      if (!lock) {
        // Duplicate window — ask the live instance to come to the front before dying.
        navPopupChannel?.postMessage({ type: 'focus', url: canonicalPath });
        resolve(false);
        return;
      }
      if (navPopupChannel) {
        navPopupChannel.addEventListener('message', (event) => {
          if (!isNavPopupMessage(event.data)) return;
          const { type, url } = event.data;
          if (type === 'announce') {
            navPopupChannel.postMessage({ type: 'opened', url: canonicalPath });
          } else if (url !== canonicalPath) {
            return;
          } else if (type === 'ping') {
            navPopupChannel.postMessage({ type: 'pong', url: canonicalPath });
          } else if (type === 'focus') {
            // Best effort: browsers may refuse a programmatic raise without
            // user activation in THIS window; the opener's toast covers that.
            window.focus();
          }
        });
        navPopupChannel.postMessage({ type: 'opened', url: canonicalPath });
        window.addEventListener('pagehide', () => {
          navPopupChannel.postMessage({ type: 'closed', url: canonicalPath });
        });
      }
      resolve(true);
      // Never resolves — the lock is held until the window closes or crashes.
      return new Promise(() => {});
    });
  });
}

// 'opened' covers both a fresh window and focusing a still-reachable one; 'focused' means a
// live isolated window was asked to come to the front; 'blocked' means the browser refused.
export type OpenNavPopupResult = 'opened' | 'focused' | 'blocked';

// Single copy for every popup click site: a blocked popup otherwise fails silently, and a
// 'focused' window may decline the programmatic raise, so tell the user where it lives.
export function notifyNavPopupResult(result: OpenNavPopupResult, label: string): void {
  if (result === 'blocked') {
    toast.error(`The browser blocked the ${label} window. Allow popups for this site and try again.`);
  } else if (result === 'focused') {
    toast(`${label} is already open in another window.`);
  }
}

// Synchronous on purpose: `window.open` must run inside the click's user-gesture (awaiting
// anything first makes Firefox/Safari block it); duplicate detection is the popup's self-close.
export function openNavPopup(url: string): OpenNavPopupResult {
  const canonicalPath = canonicalNavPopupPath(url);
  // Fast path: a still-reachable handle (non-isolated docs, or isolated ones until their COOP
  // navigation commits) — also collapses a rapid double-click onto the first window.
  const existing = navPopups.get(canonicalPath);
  if (existing && !existing.closed) {
    existing.focus();
    return 'opened';
  }
  // A live isolated window (severed handle, but registered via the channel): ask it to focus
  // itself; the paired ping arms the stale watchdog so a crashed popup gets dropped.
  if (navPopupChannel && livePopupUrls.has(canonicalPath)) {
    navPopupChannel.postMessage({ type: 'focus', url: canonicalPath });
    navPopupChannel.postMessage({ type: 'ping', url: canonicalPath });
    // Never reset a pending watchdog: rapid re-clicks would push the deadline out and a ghost
    // entry would never expire. The first unanswered ping wins; a live pong clears the timer.
    if (!stalePopupTimers.has(canonicalPath)) {
      stalePopupTimers.set(
        canonicalPath,
        setTimeout(() => {
          stalePopupTimers.delete(canonicalPath);
          livePopupUrls.delete(canonicalPath);
        }, 2000),
      );
    }
    return 'focused';
  }
  // Named reuse can NOT navigate a running isolated popup (COOP moved it to another browsing
  // context group), so this open() lands in a fresh window that self-closes on the popup lock.
  const name = 'boss-popup-' + canonicalPath.replace(/[^a-zA-Z0-9]/g, '-');
  const win = window.open(url, name, 'popup=yes,width=1024,height=720,resizable=yes,scrollbars=no');
  if (!win) return 'blocked';
  navPopups.set(canonicalPath, win);
  return 'opened';
}
