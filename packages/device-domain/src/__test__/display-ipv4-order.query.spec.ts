// Proves the ipv4 sort term parsing and that the ordered delegate keeps the paginateQuery where, page and row order.
import { describe, expect, it, vi } from 'vitest';
import { orderDeviceIdsByDisplayIpv4, orderedPageDelegate, parseIpSortDirection } from '../display-ipv4-order.query';

describe('parseIpSortDirection', () => {
  it.each([
    ['ipv4:desc', 'desc'],
    ['ip:asc', 'asc'],
    ['ipv4', 'asc'],
    ['ipv4:desc,name:asc', 'desc'],
    ['name:asc,ipv4:desc', undefined],
    ['ipv4Name:asc', undefined],
    ['', undefined],
    [undefined, undefined],
  ])('reads %s as %s', (sort, direction) => {
    expect(parseIpSortDirection(sort)).toBe(direction);
  });
});

describe('orderedPageDelegate', () => {
  const where = { name: 'srv' };

  it('orders the ids matching the where, then loads only the page rows in that order', async () => {
    const delegate = { findMany: vi.fn().mockResolvedValue([{ id: 'a' }, { id: 'b' }]), count: vi.fn() };
    const findIds = vi.fn().mockResolvedValue([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    const orderPage = vi.fn().mockResolvedValue(['b', 'a']);

    const rows = await orderedPageDelegate(delegate, findIds, orderPage).findMany({
      where,
      orderBy: [{ name: 'asc' }],
      skip: 2,
      take: 2,
      include: { server: true },
    });

    expect(findIds).toHaveBeenCalledWith(where);
    expect(orderPage).toHaveBeenCalledWith(['a', 'b', 'c'], 2, 2);
    expect(delegate.findMany).toHaveBeenCalledWith({ where: { id: { in: ['b', 'a'] } }, include: { server: true } });
    expect(rows).toEqual([{ id: 'b' }, { id: 'a' }]);
  });

  it('loads no rows when nothing matches or the page is past the end', async () => {
    const delegate = { findMany: vi.fn(), count: vi.fn() };
    const orderPage = vi.fn().mockResolvedValue([]);

    expect(await orderedPageDelegate(delegate, async () => [], orderPage).findMany({ where })).toEqual([]);
    expect(orderPage).not.toHaveBeenCalled();
    expect(await orderedPageDelegate(delegate, async () => [{ id: 'a' }], orderPage).findMany({ where })).toEqual([]);
    expect(delegate.findMany).not.toHaveBeenCalled();
  });

  it('counts through the wrapped delegate', async () => {
    const delegate = { findMany: vi.fn(), count: vi.fn().mockResolvedValue(3) };

    expect(await orderedPageDelegate(delegate, vi.fn(), vi.fn()).count({ where })).toBe(3);
    expect(delegate.count).toHaveBeenCalledWith({ where });
  });
});

it('runs no query for an empty id list', async () => {
  const $queryRaw = vi.fn();
  expect(await orderDeviceIdsByDisplayIpv4({ $queryRaw }, [], 'asc', 0, 20)).toEqual([]);
  expect($queryRaw).not.toHaveBeenCalled();
});
