import type { App, Locator, Screen } from 'e2e';
import { credentials, expect } from 'e2e';
import { z } from 'zod';
import { type AuthApi, requestFailed, signIn } from './auth.js';
import { expectAppShell, ownerApi, page, parseResponse } from './organizations.js';

const PRIVATE_ASN_MIN = 4_200_000_000;
const PRIVATE_ASN_SPAN = 94_967_294;

const NamedBody = z.object({ id: z.string(), name: z.string() });
const AsnBody = z.object({ id: z.string(), asn: z.number() });
const AddressBody = z.object({
  id: z.string(),
  address: z.string(),
  vrf: z.object({ name: z.string() }).nullish(),
});
const ZoneBody = z.object({ id: z.string(), name: z.string() });
const SessionBody = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  deviceId: z.string().nullable(),
  localAsnId: z.string().nullable(),
  remoteAsnId: z.string().nullable(),
  localAddressId: z.string().nullable(),
  remoteAddressId: z.string().nullable(),
  peerGroupId: z.string().nullable(),
  prefixListInId: z.string().nullable(),
  prefixListOutId: z.string().nullable(),
});
const RuleBody = z.object({
  id: z.string(),
  action: z.string(),
  prefix: z.string().nullable(),
  ge: z.number().nullable(),
  le: z.number().nullable(),
  sequence: z.number(),
});
const PrefixListBody = z.object({
  id: z.string(),
  name: z.string(),
  family: z.string().nullable(),
  rules: z.array(RuleBody),
});

/** Must match `useIpAddressOptions` in apps/web/src/components/fk-comboboxes.tsx, which labels picker options. */
function ipOptionLabel(ip: z.infer<typeof AddressBody>): string {
  return `${ip.address} · ${ip.vrf?.name ?? 'Global'}`;
}

export type Session = z.infer<typeof SessionBody>;
export type Rule = z.infer<typeof RuleBody>;
export type PrefixList = z.infer<typeof PrefixListBody>;
export type Named = z.infer<typeof NamedBody>;
export type Asn = z.infer<typeof AsnBody>;
export type SessionFields = Partial<Omit<Session, 'id' | 'name'>>;
export type RuleFields = {
  action?: string;
  sequence: number;
  prefix?: string | null;
  ge?: number | null;
  le?: number | null;
};

/** Every record a test creates carries the lab's tag, so cleanup finds UI-created records by name. */
export class BgpLab {
  readonly tag = `verify-bgp-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  private readonly asnIds: string[] = [];

  constructor(readonly api: AuthApi) {}

  name(label: string): string {
    return `${this.tag}-${label}`;
  }

  async createAsn(): Promise<Asn> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const asn = PRIVATE_ASN_MIN + Math.floor(Math.random() * PRIVATE_ASN_SPAN);
      const response = await this.api.request('POST', '/api/v1/asns', { asn, description: this.tag });
      if (response.status === 409) continue;
      const created = parseResponse(response, 201, AsnBody, 'asn creation');
      this.asnIds.push(created.id);
      return created;
    }
    throw new Error('five random private ASNs were all taken');
  }

  async seededAsn(asn: number): Promise<Asn> {
    const listed = await this.list(`/api/v1/asns?search=${asn}`, AsnBody, 'asns');
    const found = listed.find((candidate) => candidate.asn === asn);
    if (!found) throw new Error(`the supplier has no seeded AS${asn}`);
    return found;
  }

  async device(name: string): Promise<Named> {
    const listed = await this.list(`/api/v1/servers?search=${encodeURIComponent(name)}`, NamedBody, 'devices');
    const found = listed.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`the supplier has no device ${name}`);
    return found;
  }

  async zones(): Promise<Named[]> {
    return this.list('/api/v1/zones', ZoneBody, 'zones');
  }

  async addresses(): Promise<{ id: string; address: string; option: string }[]> {
    const listed = await this.list('/api/v1/ipam/ip-addresses', AddressBody, 'ip addresses');
    if (listed.length < 2) throw new Error(`the supplier needs two IP addresses; found ${listed.length}`);
    return listed.map((ip) => ({ id: ip.id, address: ip.address, option: ipOptionLabel(ip) }));
  }

  async createPeerGroup(label: string): Promise<Named> {
    const response = await this.api.request('POST', '/api/v1/bgp/peer-groups', { name: this.name(label) });
    return parseResponse(response, 201, NamedBody, 'peer group creation');
  }

  async createPrefixList(label: string, family: string | null = 'ipv4'): Promise<PrefixList> {
    const response = await this.api.request('POST', '/api/v1/bgp/prefix-lists', { name: this.name(label), family });
    return parseResponse(response, 201, PrefixListBody, 'prefix list creation');
  }

  async createRule(prefixListId: string, rule: RuleFields): Promise<Rule> {
    const response = await this.api.request('POST', '/api/v1/bgp/prefix-list-rules', {
      action: 'permit',
      ...rule,
      prefixListId,
    });
    return parseResponse(response, 201, RuleBody, 'prefix list rule creation');
  }

  async createSession(label: string, fields: SessionFields = {}): Promise<Session> {
    const response = await this.api.request('POST', '/api/v1/bgp/sessions', { name: this.name(label), ...fields });
    return parseResponse(response, 201, SessionBody, 'bgp session creation');
  }

  async session(id: string): Promise<Session | null> {
    const response = await this.api.request('GET', `/api/v1/bgp/sessions/${id}`);
    if (response.status === 404) return null;
    return parseResponse(response, 200, SessionBody, 'reading the bgp session');
  }

  async sessionsNamed(name: string): Promise<Session[]> {
    const listed = await this.list(`/api/v1/bgp/sessions?search=${encodeURIComponent(name)}`, SessionBody, 'sessions');
    return listed.filter((session) => session.name === name);
  }

  async prefixList(id: string): Promise<PrefixList | null> {
    const response = await this.api.request('GET', `/api/v1/bgp/prefix-lists/${id}`);
    if (response.status === 404) return null;
    return parseResponse(response, 200, PrefixListBody, 'reading the prefix list');
  }

  async named(resource: 'peer-groups' | 'prefix-lists', name: string): Promise<Named | null> {
    const listed = await this.list(`/api/v1/bgp/${resource}?search=${encodeURIComponent(name)}`, NamedBody, resource);
    return listed.find((record) => record.name === name) ?? null;
  }

  async refusal(method: string, path: string, body?: unknown): Promise<{ status: number; message: string }> {
    const response = await this.api.request(method, path, body);
    const parsed = z.object({ message: z.string() }).safeParse(response.body);
    return { status: response.status, message: parsed.success ? parsed.data.message : '' };
  }

  async cleanup(): Promise<void> {
    const failures: unknown[] = [];
    for (const resource of ['sessions', 'peer-groups', 'prefix-lists']) {
      const path = `/api/v1/bgp/${resource}`;
      try {
        for (const record of await this.list(`${path}?search=${this.tag}`, NamedBody, resource)) {
          if (!record.name.startsWith(this.tag)) continue;
          const removed = await this.api.request('DELETE', `${path}/${record.id}`, {});
          if (removed.status !== 204) failures.push(requestFailed(`cleanup of ${record.name}`, removed));
        }
      } catch (error) {
        failures.push(error);
      }
    }
    for (const id of this.asnIds) {
      const removed = await this.api.request('DELETE', `/api/v1/asns/${id}`, {});
      if (removed.status !== 204 && removed.status !== 404)
        failures.push(requestFailed(`cleanup of asn ${id}`, removed));
    }
    if (failures.length > 0) throw new AggregateError(failures, `cleanup left ${this.tag} records behind`);
  }

  private async list<T extends z.ZodType>(path: string, item: T, name: string): Promise<z.infer<T>[]> {
    const separator = path.includes('?') ? '&' : '?';
    const response = await this.api.request('GET', `${path}${separator}pageSize=100`);
    return parseResponse(response, 200, page(item), `listing ${name}`).data;
  }
}

export async function withBgpLab(run: (lab: BgpLab) => Promise<void>): Promise<void> {
  const lab = new BgpLab(await ownerApi());
  try {
    await run(lab);
  } catch (testFailure) {
    try {
      await lab.cleanup();
    } catch (cleanupFailure) {
      throw new AggregateError([testFailure, cleanupFailure], 'the test failed and the cleanup failed too');
    }
    throw testFailure;
  }
  await lab.cleanup();
}

export async function signInAsSupplier(app: App, screen: Screen): Promise<void> {
  const owner = credentials.user('owner');
  // A dev server that has just re-optimized its dependencies can take well past the default wait to first render.
  await signIn(app, screen, owner.username, owner.password, { timeout: 90_000 });
  await expectAppShell(screen);
}

/** Form pickers search with "Search …" and list filters with their "All …" label; one popover is open at a time. */
export async function pick(screen: Screen, trigger: Locator, search: string, option: string | RegExp): Promise<void> {
  await trigger.tap();
  await screen
    .getByRole('dialog')
    .getByPlaceholder(/^(Search|All) /)
    .fill(search);
  await screen.getByRole('option', option, { exact: true }).first().tap();
}

export function sessionRow(screen: Screen, name: string): Locator {
  return screen.getByRole('row').filter({ hasText: name });
}

export async function ruleSequences(screen: Screen): Promise<string[]> {
  const rows = screen.getByRole('table').getByRole('row');
  await expect(rows.nth(1)).toBeVisible({ timeout: 30_000 });
  const texts = await rows.allTextContents();
  return texts.slice(1).map((text) => text.trim().split(/\s+/)[0] ?? '');
}

export async function fillRule(screen: Screen, rule: { sequence?: number; prefix?: string; ge?: string; le?: string }) {
  const dialog = screen.getByRole('dialog');
  if (rule.sequence !== undefined) await dialog.getByLabel('Sequence').fill(String(rule.sequence));
  if (rule.prefix !== undefined) await dialog.getByLabel('Prefix').fill(rule.prefix);
  if (rule.ge !== undefined) await dialog.getByLabel('GE').fill(rule.ge);
  if (rule.le !== undefined) await dialog.getByLabel('LE').fill(rule.le);
}
