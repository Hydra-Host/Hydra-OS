import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { FactGrid, FactStack } from '../fact-grid';

const card = (name: string) => <div key={name}>{name}</div>;

function columnsOn2xl(children: ReactNode) {
  const { container } = render(<FactGrid>{children}</FactGrid>);
  const grid = container.firstElementChild;
  if (!grid) throw new Error('FactGrid rendered nothing');
  return [...grid.classList].filter((name) => name.startsWith('2xl:'));
}

describe('FactGrid', () => {
  it('lays cards out in two columns from sm and three from 2xl', () => {
    render(<FactGrid>{[card('Identity'), card('Location'), card('Addressing')]}</FactGrid>);
    expect(screen.getByText('Identity').parentElement).toHaveClass('sm:grid-cols-2', '2xl:grid-cols-3');
  });

  it('lets its phone column shrink below the width of its cards', () => {
    render(<FactGrid>{card('Identity')}</FactGrid>);
    expect(screen.getByText('Identity').parentElement).toHaveClass('grid-cols-1');
  });

  it.each([
    ['one card', [card('A')], 2],
    ['two cards', [card('A'), card('B')], 2],
    ['three cards', [card('A'), card('B'), card('C')], 3],
    ['two cards and an omitted one', [card('A'), card('B'), false], 2],
    ['two cards in a fragment', <>{[card('A'), card('B')]}</>, 2],
    ['three cards in a fragment', <>{[card('A'), card('B'), card('C')]}</>, 3],
    ['a card and a stack of one', [card('A'), <FactStack key="s">{card('B')}</FactStack>], 2],
    ['a card and a stack of two', [card('A'), <FactStack key="s">{[card('B'), card('C')]}</FactStack>], 3],
    ['a stack of two and a card', [<FactStack key="s">{[card('A'), card('B')]}</FactStack>, card('C')], 3],
    ['a stack of one and a card', [<FactStack key="s">{card('A')}</FactStack>, card('B')], 2],
    ['a lone stack of one', <FactStack key="s">{card('A')}</FactStack>, 2],
    ['a lone stack of two', <FactStack key="s">{[card('A'), card('B')]}</FactStack>, 2],
    ['a lone stack of three', <FactStack key="s">{[card('A'), card('B'), card('C')]}</FactStack>, 3],
    [
      'two stacks of one',
      [<FactStack key="s1">{card('A')}</FactStack>, <FactStack key="s2">{card('B')}</FactStack>],
      2,
    ],
    [
      'a card and a stack of one with an omitted card',
      [card('A'), <FactStack key="s">{[card('B'), null]}</FactStack>],
      2,
    ],
  ])('on 2xl, %s take %i columns', (_, children, columns) => {
    expect(columnsOn2xl(children)).toEqual([`2xl:grid-cols-${columns}`]);
  });
});
