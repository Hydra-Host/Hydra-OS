import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import {
  COMMAND_END,
  COMMAND_START,
  CommandPayloadSchema,
  type CommandPayload,
  type CommandResult,
  writeCommandResult,
} from '../linux-api-bridge';
import { CLI_WRAPPER_SCRIPT } from '../linux-panel-constants';

const dir = mkdtempSync(join(tmpdir(), 'cli-wrapper-script-'));
const scriptPath = join(dir, 'brokkr');
writeFileSync(scriptPath, CLI_WRAPPER_SCRIPT, { mode: 0o755 });

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

let runCount = 0;

interface Run {
  marker: { id: string; name: string; args: string[]; tty: NonNullable<CommandPayload['tty']> } | null;
  stdout: string;
  stderr: string;
  status: number | null;
}

/** Runs the wrapper with stdout/stderr piped (as under `> file` or `| grep`) and plays the
 * browser: reads the marker off the terminal, then delivers `result` as the DataDevice files. */
async function run(
  args: string[],
  result: CommandResult = { stdout: '', stderr: '', exitCode: 0 },
  env: Record<string, string> = {},
): Promise<Run> {
  const runDir = join(dir, `run-${++runCount}`);
  const resultDir = join(runDir, 'results');
  const ttyPath = join(runDir, 'tty');
  mkdirSync(resultDir, { recursive: true });
  writeFileSync(ttyPath, '');

  const child = spawn('bash', [scriptPath, ...args], {
    env: { ...process.env, BROKKR_TTY: ttyPath, BROKKR_RESULT_DIR: resultDir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  let exited = false;
  const status = new Promise<number | null>((resolve) =>
    child.on('close', (code) => {
      exited = true;
      resolve(code);
    }),
  );

  let marker: Run['marker'] = null;
  const deadline = Date.now() + 25_000;
  while (!exited && Date.now() < deadline) {
    const terminal = readFileSync(ttyPath, 'utf8');
    const start = terminal.indexOf(COMMAND_START);
    const end = start === -1 ? -1 : terminal.indexOf(COMMAND_END, start + COMMAND_START.length);
    if (end !== -1) {
      const { id, name, args64, tty } = CommandPayloadSchema.parse(
        JSON.parse(terminal.slice(start + COMMAND_START.length, end)),
      );
      if (!id || !name || !args64 || !tty) throw new Error('expected a complete command payload');
      marker = {
        id,
        name,
        args: args64.map((value) => Buffer.from(value, 'base64').toString('utf8')),
        tty,
      };
      await writeCommandResult(
        { writeFile: async (path, content) => writeFileSync(join(resultDir, path), content) },
        id,
        result,
      );
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!exited && !marker) child.kill();
  const code = await status;
  return { marker, stdout, stderr, status: code };
}

describe('CLI_WRAPPER_SCRIPT arg encoding', () => {
  const roundTrip = async (args: string[]) => (await run(args)).marker?.args;

  it('round-trips plain args', async () => {
    expect(await roundTrip(['servers', 'list', '--json'])).toEqual(['servers', 'list', '--json']);
  });

  it('round-trips no args', async () => {
    expect(await roundTrip([])).toEqual([]);
  });

  it('survives quotes, backslashes, and JSON-hostile characters', async () => {
    const args = ['say "hi"', 'back\\slash', '{"k":"v"}', "it's"];
    expect(await roundTrip(args)).toEqual(args);
  });

  it('survives newlines and control characters', async () => {
    const args = ['line1\nline2', 'tab\there', 'bell'];
    expect(await roundTrip(args)).toEqual(args);
  });

  it('survives multi-byte utf-8', async () => {
    const args = ['naïve — ✓', '日本語'];
    expect(await roundTrip(args)).toEqual(args);
  });

  it('survives args long enough that base64 wraps its output (tr strips the newlines)', async () => {
    const args = ['x'.repeat(200), 'n-and-\\backslash-'.repeat(10), 'word '.repeat(40).trim()];
    expect(await roundTrip(args)).toEqual(args);
  });
});

describe('CLI_WRAPPER_SCRIPT command name', () => {
  it('sends the name the guest function sets, and hydraos when none is set', async () => {
    expect((await run(['--help'])).marker?.name).toBe('hydraos');
    expect((await run(['--help'], undefined, { CLI_NAME: 'brokkr' })).marker?.name).toBe('brokkr');
  });
});

describe('CLI_WRAPPER_SCRIPT output streams', () => {
  it('sends the marker to the terminal and gives a redirected stdout only the command output', async () => {
    const reference = '# Hydra OS CLI Reference (for LLM consumption)\n\n{ "id": "string", "mode": "bridge" }\n';
    const { marker, stdout } = await run(['docs'], { stdout: reference, stderr: '', exitCode: 0 });

    expect(marker?.args).toEqual(['docs']);
    expect(stdout).toBe(reference);
    expect(stdout).not.toContain('BROKKR_CMD');
  });

  it('reports which streams are redirected so the browser captures them', async () => {
    const { marker } = await run(['docs']);
    expect(marker?.tty).toEqual({ stdout: false, stderr: false });
  });

  it('keeps stderr separate and exits with the command status', async () => {
    const { stdout, stderr, status } = await run(['org', 'select', 'nope'], {
      stdout: 'partial ✓\n',
      stderr: 'Error: organization not found\n',
      exitCode: 3,
    });

    expect(stdout).toBe('partial ✓\n');
    expect(stderr).toBe('Error: organization not found\n');
    expect(status).toBe(3);
  });
});
