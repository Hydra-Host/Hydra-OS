import { createRequire } from 'node:module';
import { join } from 'node:path';

const API_ROOT = process.cwd();

// resolve from plugins-config, the package that lists managed-edition as an optional dependency
const fromPluginsConfig = createRequire(
  createRequire(join(API_ROOT, 'package.json')).resolve('@hydrahost/plugins-config'),
);

export function packageInstalled(name: string): boolean {
  try {
    fromPluginsConfig.resolve(`${name}/package.json`);
    return true;
  } catch {
    return false;
  }
}

export function managedEditionInstalled(): boolean {
  return packageInstalled('@hydrahost/managed-edition');
}

export function testOperatorFile(): string {
  return join(API_ROOT, 'test', 'hydraos', managedEditionInstalled() ? 'managed.json' : 'boss.json');
}
