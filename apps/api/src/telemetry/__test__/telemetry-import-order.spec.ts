import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

describe('main.ts telemetry import order', () => {
  const source = readFileSync(join(__dirname, '..', '..', 'main.ts'), 'utf8');

  it('initializes telemetry after the env file and before plugins-config and @nestjs/core', () => {
    const envFileIndex = source.search(/^import '\.\/load-env';?$/m);
    const telemetryIndex = source.search(/^import .*'\.\/telemetry\/init';?$/m);
    const pluginsIndex = source.search(/^import [^;]*from '@hydrahost\/plugins-config';?$/m);
    const nestCoreIndex = source.search(/^import .*from '@nestjs\/core';?$/m);
    const hubModuleIndex = source.search(/^import .*from '\.\/hub-module';?$/m);

    expect(envFileIndex).toBe(source.search(/^import /m));
    expect(telemetryIndex).toBeGreaterThanOrEqual(0);
    expect(pluginsIndex).toBeGreaterThanOrEqual(0);
    expect(nestCoreIndex).toBeGreaterThanOrEqual(0);
    expect(hubModuleIndex).toBeGreaterThanOrEqual(0);

    expect(telemetryIndex).toBeGreaterThan(envFileIndex);
    expect(telemetryIndex).toBeLessThan(pluginsIndex);
    expect(telemetryIndex).toBeLessThan(nestCoreIndex);
    expect(telemetryIndex).toBeLessThan(hubModuleIndex);
  });

  it('init.ts imports only @repo/telemetry — anything else would load before instrumentation and escape tracing', () => {
    const initSource = readFileSync(join(__dirname, '..', 'init.ts'), 'utf8');
    const specifiers = [...initSource.matchAll(/^import\s+(?:[^'\n]*from\s+)?'([^']+)'/gm)]
      .map((match) => match[1])
      .filter((specifier) => specifier !== undefined);
    expect(specifiers).toEqual(['@repo/telemetry']);
  });
});
