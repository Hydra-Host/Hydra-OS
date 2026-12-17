import type { PaginationMeta } from '@repo/api-client';
import { cliName } from '@repo/cli-core/cli-name';
import chalk from 'chalk';
import type { Command } from 'commander';
import { fail, getErrorMessage } from './format.js';
import { startSpinner } from './spinner.js';

export type { PaginationMeta };

const MAX_PAGE_SIZE = 100;

export interface PaginationQuery {
  page: number;
  pageSize: number;
  sort?: string;
  search?: string;
  filters?: string;
}

export interface PaginationFlags {
  page: string;
  pageSize: string;
  json: boolean;
  sort?: string;
  search?: string;
  filters?: string;
}

export function paginationOptions(cmd: Command, defaultPageSize = 20): Command {
  return cmd
    .option('--page <number>', 'Page number', '1')
    .option('--page-size <number>', 'Items per page (max 100)', String(defaultPageSize))
    .option('--json', 'Output as JSON', false);
}

export function sortOption(cmd: Command): Command {
  return cmd.option('--sort <expr>', 'Sort expression: "field:asc|desc,field:asc|desc". Sortable fields listed below.');
}

export function searchOption(cmd: Command): Command {
  return cmd.option('--search <query>', 'Free-text search, max 200 chars. Searchable fields listed below.');
}

export function filtersOption(cmd: Command): Command {
  return cmd.option(
    '--filters <expr>',
    'Filter expression: "field:op:value|field:op:value". Filterable fields listed below.',
  );
}

export const FILTER_GRAMMAR_HELP = `Filter grammar:
  --filters "field:op:value|field:op:value"    Pipe-delimited (AND across fields)
  Operators: eq, neq, gt, gte, lt, lte, contains
  String eq/neq/contains are case-insensitive. Numbers and dates coerce automatically.
  Repeating the same field with eq OR-combines the values (e.g. "role:eq:A|role:eq:B").
  Unknown fields and invalid values are silently dropped by the API.

Sort grammar:
  --sort "field:dir,field:dir"                 Comma-delimited; dir is "asc" (default) or "desc".
  Unknown fields are dropped; if nothing valid remains the resource default is used.

Search grammar:
  --search "text"                              Free text, max 200 chars, case-insensitive substring.
  Matches if the text appears in any of the resource's searchable fields.`;

export function renderJson(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

const SORT_TERM = /^[A-Za-z0-9_.]+(:(asc|desc))?$/;

function parsePositiveInt(value: string, option: string, max?: number): number {
  const n = /^\d+$/.test(value.trim()) ? parseInt(value, 10) : 0;
  if (n < 1 || (max !== undefined && n > max)) {
    fail(
      `${option} must be a whole number ${max === undefined ? 'of at least 1' : `from 1 to ${max}`}, got "${value}"`,
    );
  }
  return n;
}

function validateSort(sort: string): string {
  for (const term of sort.split(',')) {
    if (!SORT_TERM.test(term.trim())) {
      fail(`--sort term "${term.trim()}" must be "field" or "field:asc|desc"`);
    }
  }
  return sort;
}

export function buildQuery(flags: PaginationFlags): PaginationQuery {
  return {
    page: parsePositiveInt(flags.page, '--page'),
    pageSize: parsePositiveInt(flags.pageSize, '--page-size', MAX_PAGE_SIZE),
    ...(flags.sort ? { sort: validateSort(flags.sort) } : {}),
    ...(flags.search ? { search: flags.search.slice(0, 200) } : {}),
    ...(flags.filters ? { filters: flags.filters } : {}),
  };
}

export async function fetchPage<T>(
  fetcher: (query: PaginationQuery) => Promise<{
    data: T[];
    meta: PaginationMeta;
  }>,
  flags: PaginationFlags,
): Promise<{ data: T[]; meta: PaginationMeta }> {
  return fetcher(buildQuery(flags));
}

export function paginationFooter(meta: PaginationMeta | undefined, nextCommand: string): string | undefined {
  if (!meta) return undefined;
  if (meta.totalPages <= 1) return `${meta.totalItems} total`;
  return `Page ${meta.page}/${meta.totalPages} (${meta.totalItems} total) — next: ${cliName()} ${nextCommand} --page ${meta.page + 1}`;
}

export async function withSpinner<T>(
  message: string,
  fn: () => Promise<T>,
  opts?: { onError?: (err: unknown) => never | void; quietFail?: boolean },
): Promise<T> {
  const spinner = startSpinner(message);
  try {
    const result = await fn();
    spinner.stop();
    return result;
  } catch (err) {
    if (opts?.quietFail) {
      spinner.stop();
    } else {
      spinner.fail(chalk.red(getErrorMessage(err)));
    }
    if (opts?.onError) {
      opts.onError(err);
    }
    process.exit(1);
  }
}
