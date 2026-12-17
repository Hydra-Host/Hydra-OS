import chalk, { chalkStderr } from 'chalk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getBashCompletionScript, runHydraOsCommand } from '../browser-entry.js';

// runHydraOsCommand patches the bundle's process shim; Node's own process has read-only streams.
const hostProcess = globalThis.process;
await import('../shims/globals.js');
const browserProcess = globalThis.process;
globalThis.process = hostProcess;

const hostLevels = { stdout: chalk.level, stderr: chalkStderr.level };

beforeEach(() => {
  vi.stubGlobal('process', browserProcess);
  // In the browser bundle the shim's FORCE_COLOR=3 sets chalk's level before any command runs.
  chalk.level = 3;
  chalkStderr.level = 3;
});

afterEach(() => {
  vi.unstubAllGlobals();
  chalk.level = hostLevels.stdout;
  chalkStderr.level = hostLevels.stderr;
});

async function run(args: string[], tty = { stdoutIsTTY: false, stderrIsTTY: false }) {
  const out = { stdout: '', stderr: '' };
  const handle = runHydraOsCommand(args, { stdout: (s) => (out.stdout += s), stderr: (s) => (out.stderr += s) }, tty);
  const exitCode = await handle.done;
  return { ...out, exitCode };
}

it('loads the command tree for browser completion', async () => {
  const script = await getBashCompletionScript();
  expect(script).toContain('complete -o default -F _hydraos_complete hydraos brokkr');
  expect(script).toContain('dcim servers');
});

describe('runHydraOsCommand', () => {
  it('writes the docs reference to stdout only and exits 0', async () => {
    const { stdout, stderr, exitCode } = await run(['docs']);

    expect(stdout.split('\n')[0]).toBe('# Hydra OS CLI Reference (for LLM consumption)');
    expect(stdout).toContain('{ "id": "string", "mode": "bridge" }');
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
  });

  it('writes a usage error to stderr only and exits with its status', async () => {
    const { stdout, stderr, exitCode } = await run(['no-such-command']);

    expect(stdout).toBe('');
    expect(stderr).toContain("unknown command 'no-such-command'");
    expect(exitCode).toBe(1);
  });

  it('writes no colour escapes to a redirected stream', async () => {
    const { stdout, stderr, exitCode } = await run(['completion', 'script', 'nosh']);

    expect(stderr).toContain('Unsupported shell "nosh"');
    expect(stdout + stderr).not.toContain('\x1b');
    expect(exitCode).toBe(1);
  });

  it('writes no colour escapes to a redirected stderr while stdout is a terminal', async () => {
    const { stderr } = await run(['completion', 'script', 'nosh'], { stdoutIsTTY: true, stderrIsTTY: false });

    expect(stderr).toContain('Unsupported shell "nosh"');
    expect(stderr).not.toContain('\x1b');
  });

  it('keeps colour when both streams are terminals', async () => {
    const { stderr } = await run(['completion', 'script', 'nosh'], { stdoutIsTTY: true, stderrIsTTY: true });

    expect(stderr).toContain('\x1b[31m');
  });
});
