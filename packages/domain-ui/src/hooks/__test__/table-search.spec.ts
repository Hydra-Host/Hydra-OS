import { describe, expect, it } from 'vitest';
import { EMPTY_TABLE_SEARCH, validateTableSearch } from '../table-search';

describe('validateTableSearch', () => {
  it('keeps the known keys, drops the others and leaves absent optional keys out', () => {
    expect(validateTableSearch({ page: 2, sort: 'name', filters: 'a:eq:b', x: 1 })).toEqual({
      page: 2,
      pageSize: undefined,
      sort: 'name',
      search: undefined,
      filters: 'a:eq:b',
    });
  });

  it('drops a value of the wrong type', () => {
    expect(validateTableSearch({ page: '2', pageSize: 25, search: 7, columns: 3, panel: 'row-1' })).toEqual({
      page: undefined,
      pageSize: 25,
      sort: undefined,
      search: undefined,
      panel: 'row-1',
    });
  });

  it('gives the empty search for an empty input', () => {
    expect(validateTableSearch({})).toEqual(EMPTY_TABLE_SEARCH);
  });
});
