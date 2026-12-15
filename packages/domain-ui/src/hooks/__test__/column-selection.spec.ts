import { describe, expect, it } from 'vitest';

import {
  buildColumnVisibility,
  buildTableVisibility,
  defaultVisibleIds,
  parseColumnsParam,
  pickableColumns,
  serializeColumnsParam,
} from '../column-selection';
import type { ServerColumnDef } from '../use-server-table';

interface Row {
  name: string;
  zone: string;
  serial: string;
}

const columns: ServerColumnDef<Row>[] = [
  { id: 'select', enableHiding: false, header: () => null },
  { id: 'name', header: 'Name', sortField: 'name' },
  { accessorKey: 'zone', header: 'Zone' },
  { id: 'serial', header: 'Serial', defaultHidden: true },
  { id: 'actions', header: () => null },
];

describe('pickableColumns', () => {
  it('lists hideable columns with their string header as label', () => {
    expect(pickableColumns(columns)).toEqual([
      { id: 'name', label: 'Name' },
      { id: 'zone', label: 'Zone' },
      { id: 'serial', label: 'Serial' },
      { id: 'actions', label: 'actions' },
    ]);
  });
  it('falls back to column id when header is an empty string', () => {
    expect(pickableColumns([{ id: 'actions', header: '' }])).toEqual([{ id: 'actions', label: 'actions' }]);
  });
});

describe('defaultVisibleIds', () => {
  it('excludes defaultHidden columns', () => {
    expect(defaultVisibleIds(columns)).toEqual(['name', 'zone', 'actions']);
  });
});

describe('parseColumnsParam', () => {
  const known = ['name', 'zone', 'serial', 'actions'];

  it('returns undefined when the param is absent or not a string', () => {
    expect(parseColumnsParam(undefined, known)).toBeUndefined();
    expect(parseColumnsParam(3, known)).toBeUndefined();
  });

  it('splits on commas and drops unknown ids', () => {
    expect(parseColumnsParam('serial,bogus,name', known)).toEqual(['serial', 'name']);
  });

  it('returns undefined for an empty string so the defaults apply', () => {
    expect(parseColumnsParam('', known)).toBeUndefined();
  });

  it('returns undefined when every id is unknown so the defaults apply', () => {
    expect(parseColumnsParam('bogus,old-id', known)).toBeUndefined();
  });
});

describe('serializeColumnsParam', () => {
  it('omits the param when the selection equals the default set', () => {
    expect(serializeColumnsParam(['zone', 'name'], ['name', 'zone'])).toBeUndefined();
  });

  it('joins the selection with commas otherwise', () => {
    expect(serializeColumnsParam(['name', 'serial'], ['name', 'zone'])).toBe('name,serial');
  });

  it('omits the param when every column is hidden', () => {
    expect(serializeColumnsParam([], ['name', 'zone'])).toBeUndefined();
  });
});

describe('buildColumnVisibility', () => {
  it('hides unselected columns and keeps responsive hiding for selected ones', () => {
    expect(
      buildColumnVisibility(['name', 'zone', 'serial'], ['name', 'serial'], { zone: true, serial: false }),
    ).toEqual({
      name: true,
      zone: false,
      serial: false,
    });
  });
});

describe('buildTableVisibility', () => {
  it('keeps a responsive-hidden pickable column hidden when the url selects it', () => {
    expect(buildTableVisibility(['status', 'body'], ['status', 'body'], { status: false, body: false })).toEqual({
      status: false,
      body: false,
    });
  });

  it('hides a non-pickable breakpoint column from the responsive map', () => {
    expect(buildTableVisibility(['status'], ['status'], { status: true, actions: false })).toEqual({
      status: true,
      actions: false,
    });
  });

  it('hides a pickable column the url omitted even when the breakpoint would show it', () => {
    expect(buildTableVisibility(['status', 'type'], ['status'], { status: true, type: true })).toEqual({
      status: true,
      type: false,
    });
  });
});
