import type { Command } from 'commander';
import { cliName } from './cli-name.js';
import { fail } from './output.js';

const MAX_PAGE_SIZE = 100;

export interface PaginationMeta {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
}

export interface PaginationFlags {
  page: string;
  pageSize: string;
  json: boolean;
  sort?: string;
  search?: string;
  filters?: string;
}

export interface PaginationQuery {
  page: number;
  pageSize: number;
  sort?: string;
  search?: string;
  filters?: string;
}

export function paginationOptions(cmd: Command): Command {
  return cmd
    .option('--page <number>', 'Page number', '1')
    .option('--page-size <number>', 'Items per page (max 100)', '20')
    .option('--json', 'Output as JSON', false);
}

export function sortOption(cmd: Command): Command {
  return cmd.option('--sort <expr>', 'Sort expression: "field:asc|desc,field:asc|desc".');
}

export function searchOption(cmd: Command): Command {
  return cmd.option('--search <query>', 'Free-text search, max 200 chars.');
}

export function filtersOption(cmd: Command): Command {
  return cmd.option('--filters <expr>', 'Filter expression: "field:op:value|field:op:value".');
}

export const FILTER_GRAMMAR_HELP = `Filter grammar:
  --filters "field:op:value|field:op:value"    Pipe-delimited (AND across fields)
  Operators: eq, neq, gt, gte, lt, lte, contains
Sort grammar:
  --sort "field:dir,field:dir"                 dir is "asc" (default) or "desc".
Search grammar:
  --search "text"                              Free text, max 200 chars, case-insensitive.`;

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

export function paginationFooter(meta: PaginationMeta | undefined, nextCommand: string): string | undefined {
  if (!meta) return undefined;
  if (meta.totalPages <= 1) return `${meta.totalItems} total`;
  if (meta.page >= meta.totalPages) return `Page ${meta.page}/${meta.totalPages} (${meta.totalItems} total)`;
  return `Page ${meta.page}/${meta.totalPages} (${meta.totalItems} total) — next: ${cliName()} ${nextCommand} --page ${meta.page + 1}`;
}
