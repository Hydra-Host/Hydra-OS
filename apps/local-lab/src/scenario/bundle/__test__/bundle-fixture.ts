import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ConfigTreeEntry } from '../../../contract';
import { writeBundleIndex } from '../bundle-codec';

export function knobEntry(path: string, patch: Partial<ConfigTreeEntry> = {}): ConfigTreeEntry {
  return {
    path,
    label: path,
    group: 'Test',
    description: '',
    value: null,
    default: null,
    overridden: false,
    writable: true,
    kind: 'text',
    choices: [],
    danger: false,
    applyClass: null,
    definedIn: [],
    secret: false,
    ...patch,
  };
}

export function writeMinimalBundle(dir: string, extra: Record<string, string> = {}): void {
  mkdirSync(dir, { recursive: true });
  const files: Record<string, string> = {
    'scenario.yaml': [
      'apiVersion: hydraos.scenario/v1',
      'kind: Scenario',
      'id: unit',
      'version: 1.0.0',
      'title: Unit',
      'author: hydraos',
      'authoredOn: { commit: abc, date: 2026-10-17 }',
    ].join('\n'),
    'params.schema.json': JSON.stringify({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      properties: {},
    }),
    'steps.yaml': ['apiVersion: hydraos.scenario/v1', 'kind: Steps', 'steps:', '  - step: suite.run', '    with: { file: test-smoke.test.ts }'].join('\n'),
    ...extra,
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  writeBundleIndex(dir);
}
