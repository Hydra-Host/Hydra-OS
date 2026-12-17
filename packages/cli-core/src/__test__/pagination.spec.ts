import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildQuery, paginationFooter } from '../index.js';

const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
  throw new Error('process.exit');
});
const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

afterEach(() => {
  exitSpy.mockClear();
  errorSpy.mockClear();
});

function expectRejected(flags: Parameters<typeof buildQuery>[0], option: string): void {
  expect(() => buildQuery(flags)).toThrow('process.exit');
  expect(exitSpy).toHaveBeenCalledWith(1);
  expect(errorSpy.mock.calls.flat().join(' ')).toContain(option);
}

describe('buildQuery', () => {
  it('accepts page and page-size within range', () => {
    expect(buildQuery({ page: '3', pageSize: '100', json: false })).toEqual({ page: 3, pageSize: 100 });
    expect(buildQuery({ page: '1', pageSize: '1', json: false })).toEqual({ page: 1, pageSize: 1 });
  });

  it.each(['abc', '0', '-1', '1.5', '2x', ''])('exits instead of fetching page 1 for --page %j', (page) => {
    expectRejected({ page, pageSize: '20', json: false }, '--page');
  });

  it.each(['0', '101', '999', 'abc'])('exits instead of clamping --page-size %j', (pageSize) => {
    expectRejected({ page: '1', pageSize, json: false }, '--page-size');
  });

  it('accepts sort terms in the documented grammar', () => {
    expect(
      buildQuery({ page: '1', pageSize: '20', json: false, sort: 'name, createdAt:desc,site.name:asc' }).sort,
    ).toBe('name, createdAt:desc,site.name:asc');
  });

  it.each(['bogus:sideways', 'name:sideways', 'name:DESC', 'name:asc:desc', 'name,', 'na-me'])(
    'exits instead of silently sorting ascending for --sort %j',
    (sort) => {
      expectRejected({ page: '1', pageSize: '20', json: false, sort }, '--sort');
    },
  );

  it('passes through sort/search/filters and truncates search to 200', () => {
    const q = buildQuery({
      page: '1',
      pageSize: '20',
      json: false,
      sort: 'name:asc',
      search: 'x'.repeat(250),
      filters: 'a:eq:b',
    });
    expect(q.sort).toBe('name:asc');
    expect(q.filters).toBe('a:eq:b');
    expect(q.search?.length).toBe(200);
  });
});

describe('paginationFooter', () => {
  it('returns total-only for single page and a next hint otherwise', () => {
    expect(paginationFooter({ page: 1, pageSize: 20, totalItems: 5, totalPages: 1 }, 'admin servers list')).toBe(
      '5 total',
    );
    expect(
      paginationFooter({ page: 1, pageSize: 20, totalItems: 40, totalPages: 2 }, 'admin servers list'),
    ).toContain('--page 2');
  });

  it('omits the next hint on the last page', () => {
    const footer = paginationFooter(
      { page: 2, pageSize: 20, totalItems: 40, totalPages: 2 },
      'admin servers list',
    );
    expect(footer).toBe('Page 2/2 (40 total)');
    expect(footer).not.toContain('--page 3');
  });
});
