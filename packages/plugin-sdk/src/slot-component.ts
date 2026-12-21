import type { ComponentType } from 'react';

/** @experimental A function component, or a non-array object with `$$typeof` (`memo`, `forwardRef`, `lazy`). The slot
 * id fixes the props at compile time, so only "is a component" can be checked at run time. */
export function isSlotComponent(value: unknown): value is ComponentType<Readonly<Record<string, unknown>>> {
  return (
    typeof value === 'function' ||
    (typeof value === 'object' && value !== null && !Array.isArray(value) && '$$typeof' in value)
  );
}
