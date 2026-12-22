import { createRequire } from 'node:module';

const requireFromHere = createRequire(import.meta.url);

export function installed(name: string): boolean {
  try {
    requireFromHere.resolve(`${name}/package.json`);
    return true;
  } catch {
    return false;
  }
}
