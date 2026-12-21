import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const LIVE_SCRIPTS = resolve(__dirname, '..', '..', '..', 'boot', 'initrd-live', 'scripts');

function errexitScripts(): string[] {
  return readdirSync(LIVE_SCRIPTS, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => resolve(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path, 'utf8').startsWith('#!/bin/sh -e'))
    .map((path) => relative(LIVE_SCRIPTS, path));
}

function stderrWrites(script: string): string[] {
  return readFileSync(resolve(LIVE_SCRIPTS, script), 'utf8')
    .split('\n')
    .filter((line) => line.includes('>&2'));
}

function chrootCalls(script: string): string[] {
  return readFileSync(resolve(LIVE_SCRIPTS, script), 'utf8')
    .split('\n')
    .filter((line) => /\bchroot\s/.test(line))
    .map((line) => line.trim());
}

describe('live initramfs scripts on a console that refuses writes', () => {
  it('finds the scripts that run under errexit', () => {
    expect(errexitScripts()).toEqual(expect.arrayContaining(['init-bottom/brokkr', 'init-bottom/trust']));
  });

  it.each(errexitScripts())('%s guards every write to stderr', (script) => {
    expect(stderrWrites(script).filter((line) => !line.includes('|| true'))).toEqual([]);
  });

  it.each(errexitScripts())('%s keeps running when a write to stderr fails', (script) => {
    const writes = stderrWrites(script);
    const call = writes.some((line) => /^log\s*\(\)/.test(line)) ? ['log probe'] : [];
    const probe = ['exec 2>&-', 'set -e', ...writes, ...call, 'echo survived'].join('\n');
    const run = spawnSync('sh', ['-c', probe], { encoding: 'utf8' });
    expect([run.status, run.error, run.stderr, run.stdout?.trim()]).toEqual([0, undefined, '', 'survived']);
  });

  it.each(errexitScripts())('%s runs each chroot command to its end when stdout fails', (script) => {
    const calls = chrootCalls(script);
    const stub = `chroot() { sh -ec 'echo started; echo finished >&3'; }`;
    const probe = [stub, 'exec 1>&-', ...calls.map((call) => `${call} :; fi`)].join('\n');
    const run = spawnSync('sh', ['-c', probe], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
    expect([run.status, run.error, run.output[3]]).toEqual([0, undefined, 'finished\n'.repeat(calls.length)]);
  });
});
