import { pluginRoutePrefix } from '@hydrahost/plugin-runtime';
import { API_PREFIX, PATH_ALIAS_METHODS, type PathAliasMethod, type PluginPathAlias } from '@hydrahost/plugin-sdk';
import type { LoggerService } from '@nestjs/common';
import { isAppRoute, type AppRouter } from '@ts-rest/core';
import { z } from 'zod';

export const PATH_ALIAS_SOURCE_ROOT = `${API_PREFIX}/admin/`;
export const PATH_ALIAS_HUB_ROOT = `${API_PREFIX}/`;

export const PATH_ALIAS_RULES = {
  PA1: '`pathAliases` is not a list of entries with `domain`, `method`, `from`, `to`, `since` and `endsOn`',
  PA2: '`from` is not a path of literal and `:name` segments below `/api/v1/admin/`, or below `/api/v1/` outside `admin` and `plugins`',
  PA3: '`to` is not the path of a route of the same plugin, below its plugin prefix, with the same method',
  PA4: '`from` and `to` do not name the same parameters',
  PA5: '`from` fits a route that the hub serves',
  PA6: 'two entries have the same method and the same pattern shape',
  PA7: '`since` is not before `endsOn`',
  PA8: 'the first segment of `from` below `/api/v1/admin/` is not a literal',
  PA9: 'the first segment of `from` below `/api/v1/` is not the `domain` of the entry',
} as const satisfies Record<string, string>;

type PathAliasRule = keyof typeof PATH_ALIAS_RULES;

export interface PathAliasSource {
  pluginId: string;
  declared: unknown;
}

export interface ServedRoute {
  pluginId?: string;
  method: string;
  path: string;
}

export interface PathAlias {
  pluginId: string;
  domain: string;
  method: PathAliasMethod;
  from: string;
  to: string;
  deprecatedAt: Date;
  endsAt: Date;
}

export interface PathAliasMatch {
  alias: PathAlias;
  target: string;
}

export interface PathAliasLookup {
  match(method: string, path: string): PathAliasMatch | undefined;
}

export class PathAliasError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(['path aliases failed the boot checks:', ...problems.map((problem) => `- ${problem}`)].join('\n'));
    this.name = 'PathAliasError';
    this.problems = problems;
  }
}

interface Segment {
  param: boolean;
  text: string;
}

const LITERAL_SEGMENT = /^[A-Za-z0-9._~-]+$/;
export const PARAM_SEGMENT_SOURCE = ':[A-Za-z][A-Za-z0-9_]*';
const PARAM_SEGMENT = new RegExp(`^${PARAM_SEGMENT_SOURCE}$`);
const DOT_SEGMENTS = new Set(['.', '..']);
const ALL_METHODS = 'ALL';
const SOURCE_ROOT_DEPTH = PATH_ALIAS_SOURCE_ROOT.split('/').filter(Boolean).length;
const HUB_ROOT_DEPTH = PATH_ALIAS_HUB_ROOT.split('/').filter(Boolean).length;
// the admin root keeps its own rules, and the routes of plugins sit below `plugins`
const RESERVED_HUB_AREAS = new Set(['admin', 'plugins']);

function isRealDay(value: string): boolean {
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

const daySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isRealDay);

// the check is per field: strictNullChecks is off here, so the inferred object type has only optional keys
const entrySchema = z
  .object({
    domain: z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/),
    method: z.enum(PATH_ALIAS_METHODS),
    from: z.string(),
    to: z.string(),
    since: daySchema,
    endsOn: daySchema,
  } satisfies { [K in keyof PluginPathAlias]-?: z.ZodType<PluginPathAlias[K]> })
  .strict();

const readableEntrySchema = z.object({ method: z.string(), from: z.string(), to: z.string() });

function parsePattern(path: string): Segment[] | undefined {
  if (!path.startsWith('/')) return undefined;
  const segments: Segment[] = [];
  for (const text of path.slice(1).split('/')) {
    if (PARAM_SEGMENT.test(text)) segments.push({ param: true, text: text.slice(1) });
    else if (LITERAL_SEGMENT.test(text) && !DOT_SEGMENTS.has(text)) segments.push({ param: false, text });
    else return undefined;
  }
  return segments;
}

function paramNames(segments: readonly Segment[]): string[] {
  return segments.filter((segment) => segment.param).map((segment) => segment.text);
}

function isAdminSource(from: string): boolean {
  return from.startsWith(PATH_ALIAS_SOURCE_ROOT);
}

function parseSource(from: string): Segment[] | undefined {
  if (!from.startsWith(PATH_ALIAS_HUB_ROOT)) return undefined;
  const segments = parsePattern(from);
  if (!segments) return undefined;
  const area = segments.at(HUB_ROOT_DEPTH);
  if (!isAdminSource(from) && (!area || area.param || RESERVED_HUB_AREAS.has(area.text))) return undefined;
  const names = paramNames(segments);
  return new Set(names).size === names.length ? segments : undefined;
}

function sameNames(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join('/') === [...b].sort().join('/');
}

function fitsServedRoute(from: readonly Segment[], servedPath: string): boolean {
  const served = servedPath.replace(/^\/+|\/+$/g, '').split('/');
  for (const [index, text] of served.entries()) {
    if (text.startsWith('*') || text.startsWith('{*')) return true;
    const segment = from.at(index);
    if (!segment) return false;
    // the router matches literals without case
    if (!segment.param && !text.startsWith(':') && segment.text.toLowerCase() !== text.toLowerCase()) return false;
  }
  return from.length === served.length;
}

function shapeOf(segments: readonly Segment[]): string {
  return segments.map((segment) => (segment.param ? ':' : segment.text)).join('/');
}

function describeEntry(pluginId: string, entry: z.infer<typeof readableEntrySchema>): string {
  return `Plugin "${pluginId}" path alias ${entry.method} ${entry.from} -> ${entry.to}`;
}

function problem(code: PathAliasRule, subject: string): string {
  return `[${code}] ${subject}: ${PATH_ALIAS_RULES[code]}.`;
}

export function day(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function buildPathAliases(sources: readonly PathAliasSource[], served: readonly ServedRoute[]): PathAlias[] {
  const aliases: PathAlias[] = [];
  const problems: string[] = [];
  const shapes = new Set<string>();

  for (const { pluginId, declared } of sources) {
    if (declared === undefined) continue;
    if (!Array.isArray(declared)) {
      problems.push(problem('PA1', `Plugin "${pluginId}"`));
      continue;
    }
    const prefix = `${pluginRoutePrefix(pluginId)}/`;
    for (const raw of declared) {
      const parsed = entrySchema.safeParse(raw);
      if (!parsed.success) {
        const readable = readableEntrySchema.safeParse(raw);
        problems.push(
          problem('PA1', readable.success ? describeEntry(pluginId, readable.data) : `Plugin "${pluginId}"`),
        );
        continue;
      }
      const entry = parsed.data;
      const subject = describeEntry(pluginId, entry);
      const fail = (code: PathAliasRule): void => {
        problems.push(problem(code, subject));
      };
      const fitsMethod = (route: ServedRoute): boolean => route.method === entry.method || route.method === ALL_METHODS;

      const from = parseSource(entry.from);
      if (!from) fail('PA2');

      // a plugin with no route policy can serve a route outside its prefix, so both halves are checked
      const isOwnRoute = served.some(
        (route) => route.pluginId === pluginId && route.path === entry.to && fitsMethod(route),
      );
      if (!entry.to.startsWith(prefix) || !isOwnRoute) fail('PA3');

      if (from) {
        const to = parsePattern(entry.to);
        if (!to || !sameNames(paramNames(from), paramNames(to))) fail('PA4');
        // a parameter here would take the old paths of each domain that no other entry names
        if (isAdminSource(entry.from) && from.at(SOURCE_ROOT_DEPTH)?.param) fail('PA8');
        if (!isAdminSource(entry.from) && from.at(HUB_ROOT_DEPTH)?.text !== entry.domain) fail('PA9');
        if (served.some((route) => fitsMethod(route) && fitsServedRoute(from, route.path))) fail('PA5');
        const shape = `${entry.method} ${shapeOf(from)}`;
        if (shapes.has(shape)) fail('PA6');
        shapes.add(shape);
      }

      const deprecatedAt = new Date(entry.since);
      const endsAt = new Date(entry.endsOn);
      if (deprecatedAt.getTime() >= endsAt.getTime()) fail('PA7');

      aliases.push({
        pluginId,
        domain: entry.domain,
        method: entry.method,
        from: entry.from,
        to: entry.to,
        deprecatedAt,
        endsAt,
      });
    }
  }

  if (problems.length > 0) throw new PathAliasError(problems);
  return aliases;
}

export function contractRoutes(router: AppRouter): ServedRoute[] {
  return Object.values(router).flatMap((entry) =>
    isAppRoute(entry) ? [{ method: entry.method, path: entry.path }] : contractRoutes(entry),
  );
}

export function describePathAliases(
  aliases: readonly PathAlias[],
  now: Date,
  logger: Pick<LoggerService, 'log' | 'warn'>,
): void {
  for (const alias of aliases) {
    logger.log(
      `path alias ${alias.pluginId} ${alias.method} ${alias.from} -> ${alias.to} domain=${alias.domain} ` +
        `ends=${day(alias.endsAt)}`,
    );
    if (now.getTime() >= alias.endsAt.getTime()) {
      logger.warn(
        `Path alias ${alias.method} ${alias.from} of plugin "${alias.pluginId}" ended on ${day(alias.endsAt)}. ` +
          'It answers 410. Remove the entry.',
      );
    }
  }
  for (const [winner, other] of crossPluginOverlaps(aliases)) {
    logger.warn(
      `Path aliases of two plugins fit one URL: ${winner.method} ${winner.from} of plugin "${winner.pluginId}" ` +
        `and ${other.method} ${other.from} of plugin "${other.pluginId}". The entry of plugin "${winner.pluginId}" ` +
        'serves such a URL.',
    );
  }
}

interface CompiledAlias {
  alias: PathAlias;
  from: Segment[];
  /** a literal, or the place in `from` of the parameter that fills this segment */
  target: (string | number)[];
}

function compile(alias: PathAlias): CompiledAlias {
  const from = parsePattern(alias.from);
  const to = parsePattern(alias.to);
  const target = to?.map((segment) =>
    segment.param ? (from ?? []).findIndex((source) => source.param && source.text === segment.text) : segment.text,
  );
  if (!from || !target || target.includes(-1)) {
    throw new Error(`path alias ${alias.method} ${alias.from} -> ${alias.to} did not pass buildPathAliases`);
  }
  return { alias, from, target };
}

function literalFirst(a: CompiledAlias, b: CompiledAlias): number {
  for (const [index, segment] of a.from.entries()) {
    if (segment.param !== b.from[index].param) return segment.param ? 1 : -1;
  }
  return 0;
}

function fitOneUrl(a: readonly Segment[], b: readonly Segment[]): boolean {
  return a.every((segment, index) => segment.param || b[index].param || segment.text === b[index].text);
}

function areaOf({ alias, from }: CompiledAlias): string {
  const depth = isAdminSource(alias.from) ? SOURCE_ROOT_DEPTH : HUB_ROOT_DEPTH;
  return from
    .slice(0, depth + 1)
    .map((segment) => segment.text)
    .join('/');
}

function crossPluginOverlaps(aliases: readonly PathAlias[]): [winner: PathAlias, other: PathAlias][] {
  // PA8 and PA9 make the area of each entry literal, so only entries of one area are compared
  const groups = new Map<string, CompiledAlias[]>();
  const pairs: [PathAlias, PathAlias][] = [];
  for (const entry of aliases.map(compile)) {
    const key = `${entry.alias.method} ${entry.from.length} ${areaOf(entry)}`;
    const group = groups.get(key) ?? [];
    for (const earlier of group) {
      if (earlier.alias.pluginId === entry.alias.pluginId || !fitOneUrl(earlier.from, entry.from)) continue;
      pairs.push(literalFirst(earlier, entry) <= 0 ? [earlier.alias, entry.alias] : [entry.alias, earlier.alias]);
    }
    group.push(entry);
    groups.set(key, group);
  }
  return pairs;
}

function requestSegments(path: string): string[] | undefined {
  if (!path.startsWith('/')) return undefined;
  const segments = (path.endsWith('/') ? path.slice(1, -1) : path.slice(1)).split('/');
  return segments.some((segment) => segment === '' || DOT_SEGMENTS.has(segment)) ? undefined : segments;
}

function fitsRequest(from: readonly Segment[], segments: readonly string[]): boolean {
  return from.every((segment, index) => segment.param || segment.text === segments[index]);
}

function targetOf({ target }: CompiledAlias, segments: readonly string[]): string {
  return `/${target.map((part) => (typeof part === 'number' ? segments[part] : part)).join('/')}`;
}

export class PathAliasTable implements PathAliasLookup {
  // one list for each method and segment count, so only patterns that can fit one URL are ordered together
  private entries = new Map<string, CompiledAlias[]>();

  load(aliases: readonly PathAlias[]): void {
    const entries = new Map<string, CompiledAlias[]>();
    for (const alias of aliases) {
      const compiled = compile(alias);
      const key = `${alias.method} ${compiled.from.length}`;
      entries.set(key, [...(entries.get(key) ?? []), compiled]);
    }
    for (const list of entries.values()) list.sort(literalFirst);
    this.entries = entries;
  }

  match(method: string, path: string): PathAliasMatch | undefined {
    const segments = requestSegments(path);
    if (!segments) return undefined;
    const entry = this.entries.get(`${method} ${segments.length}`)?.find(({ from }) => fitsRequest(from, segments));
    return entry && { alias: entry.alias, target: targetOf(entry, segments) };
  }
}

export const hubPathAliasTable = new PathAliasTable();
