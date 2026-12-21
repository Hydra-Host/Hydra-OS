import { describe, expect, it } from 'vitest';

import { isSlotComponent } from '../slot-component';

describe('isSlotComponent', () => {
  it('accepts a function component and a wrapped component', () => {
    expect(isSlotComponent(() => null)).toBe(true);
    expect(isSlotComponent({ $$typeof: Symbol.for('react.memo') })).toBe(true);
  });

  it('rejects an array, even with a $$typeof key', () => {
    expect(isSlotComponent([])).toBe(false);
    expect(isSlotComponent(Object.assign([], { $$typeof: Symbol.for('react.memo') }))).toBe(false);
  });

  it('rejects null, a primitive and an object with no $$typeof', () => {
    expect(isSlotComponent(null)).toBe(false);
    expect(isSlotComponent(undefined)).toBe(false);
    expect(isSlotComponent('component')).toBe(false);
    expect(isSlotComponent({})).toBe(false);
  });
});
