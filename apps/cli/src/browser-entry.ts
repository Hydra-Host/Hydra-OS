import chalk, { chalkStderr } from 'chalk';

import { cliName, setCliName } from '@repo/cli-core/cli-name';

import { generateStaticBashCompletion } from './completion/static-bash.js';

// Ink's top-level await disables Rolldown's chunk merging for the entire web app if imported eagerly.
async function createBrowserProgram() {
  const { createProgram } = await import('./program.js');
  return createProgram();
}

export async function getBashCompletionScript(): Promise<string> {
  return generateStaticBashCompletion(await createBrowserProgram());
}

export interface HydraOsCommandIO {
  stdout: (str: string) => void;
  stderr: (str: string) => void;
}

export interface HydraOsCommandOptions {
  cols?: number;
  rows?: number;
  /** False when the guest shell redirects or pipes the stream; defaults to true. */
  stdoutIsTTY?: boolean;
  stderrIsTTY?: boolean;
  /** The command the guest typed, which help and hints repeat. */
  commandName?: string;
}

export interface HydraOsCommandHandle {
  /** Resolves with the command's exit status. */
  done: Promise<number>;
  sendInput: (data: string) => void;
  kill: () => void;
}

function exitCodeOf(err: unknown): number | undefined {
  if (err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number') return err.exitCode;
  return undefined;
}

export function runHydraOsCommand(
  args: string[],
  io: HydraOsCommandIO,
  options?: HydraOsCommandOptions,
): HydraOsCommandHandle {
  setCliName(options?.commandName);
  const proc = globalThis.process as unknown as Record<string, unknown>;
  const { stdout, stderr, stdin } = globalThis.process;
  const stdoutIsTTY = options?.stdoutIsTTY ?? true;
  const stderrIsTTY = options?.stderrIsTTY ?? true;

  (stdout as unknown as Record<string, unknown>).isTTY = stdoutIsTTY;
  (stderr as unknown as Record<string, unknown>).isTTY = stderrIsTTY;
  // The shim's FORCE_COLOR=3 outranks isTTY in chalk, so escapes would land in redirected files.
  // Commands print default-chalk strings to both streams (fail() goes to stderr), so it needs both.
  chalk.level = stdoutIsTTY && stderrIsTTY ? 3 : 0;
  chalkStderr.level = stderrIsTTY ? 3 : 0;
  if (options?.cols) {
    (stdout as unknown as Record<string, unknown>).columns = options.cols;
    (stderr as unknown as Record<string, unknown>).columns = options.cols;
  }
  if (options?.rows) {
    (stdout as unknown as Record<string, unknown>).rows = options.rows;
    (stderr as unknown as Record<string, unknown>).rows = options.rows;
  }

  const origStdoutWrite = stdout.write.bind(stdout);
  const origStderrWrite = stderr.write.bind(stderr);
  const origLog = console.log;
  const origError = console.error;
  const origExit = globalThis.process.exit;

  const writeProxy = (write: (str: string) => void) =>
    ((str: unknown) => {
      write(String(str));
      return true;
    }) as typeof stdout.write;
  stdout.write = writeProxy(io.stdout);
  stderr.write = writeProxy(io.stderr);
  console.log = (...a: unknown[]) => io.stdout(a.join(' ') + '\n');
  console.error = (...a: unknown[]) => io.stderr(a.join(' ') + '\n');

  type Listener = (...args: unknown[]) => void;
  type Writable = { _write?: (chunk: string, enc: string, cb: () => void) => void };
  const listeners = new Map<string, Set<Listener>>();
  const inputQueue: string[] = [];
  const pipeDests = new Set<Writable>();
  const noop = () => stdinProxy;

  const stdinProxy = {
    isTTY: true,
    setEncoding: noop,
    resume: noop,
    pause: noop,
    setRawMode: noop,
    ref: noop,
    unref: noop,
    read: (): string | null => inputQueue.shift() ?? null,
    pipe: (dest: Writable) => {
      pipeDests.add(dest);
      return dest;
    },
    unpipe: (dest?: Writable) => {
      if (dest) pipeDests.delete(dest);
      else pipeDests.clear();
      return stdinProxy;
    },
    on: (event: string, fn: Listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return stdinProxy;
    },
    off: (event: string, fn: Listener) => {
      listeners.get(event)?.delete(fn);
      return stdinProxy;
    },
    once: (event: string, fn: Listener) => {
      const wrapped: Listener = (...a) => {
        stdinProxy.off(event, wrapped);
        fn(...a);
      };
      return stdinProxy.on(event, wrapped);
    },
    addListener: (event: string, fn: Listener) => stdinProxy.on(event, fn),
    removeListener: (event: string, fn: Listener) => stdinProxy.off(event, fn),
    removeAllListeners: (event?: string) => {
      if (event) listeners.delete(event);
      else listeners.clear();
      return stdinProxy;
    },
    listenerCount: (event: string) => listeners.get(event)?.size ?? 0,
    listeners: (event: string) => [...(listeners.get(event) ?? [])],
    emit: (event: string, ...a: unknown[]) => {
      const fns = listeners.get(event);
      if (fns) for (const fn of fns) fn(...a);
    },
  };
  proc.stdin = stdinProxy;

  let inkInstance: { unmount: () => void; cleanup: () => void } | undefined;
  let resolveKilled: (() => void) | undefined;

  const sendInput = (data: string) => {
    inputQueue.push(data);
    stdinProxy.emit('readable');
  };

  const kill = () => {
    if (inkInstance) {
      inkInstance.unmount();
      inkInstance.cleanup();
      inkInstance = undefined;
    }
    resolveKilled?.();
  };

  proc.exit = ((code?: number) => {
    kill();
    throw Object.assign(new Error('process.exit'), { exitCode: code ?? 0 });
  }) as never;

  const restore = () => {
    stdout.write = origStdoutWrite;
    stderr.write = origStderrWrite;
    console.log = origLog;
    console.error = origError;
    proc.stdin = stdin;
    proc.exit = origExit;
    listeners.clear();
    inputQueue.length = 0;
  };

  const done = (async (): Promise<number> => {
    try {
      const isTui = args.length === 0 || (args.length === 1 && args[0] === 'tui');

      if (isTui) {
        const { getConnectionMode, getActiveEnv } = await import('./config/env.js');
        const { getAuthenticatedClient } = await import('./core/client.js');
        const { render } = await import('ink');
        const React = await import('react');
        const { App } = await import('./tui/app.js');

        inkInstance = render(
          React.createElement(App, {
            client: getAuthenticatedClient(),
            env: getActiveEnv(),
            orgName: getConnectionMode() === 'bridge' ? 'Browser Session' : 'CLI',
          }),
          {
            stdout: stdout as unknown as NodeJS.WriteStream,
            stdin: stdinProxy as unknown as NodeJS.ReadStream,
          },
        );

        await new Promise<void>((resolve) => {
          resolveKilled = resolve;
        });
      } else {
        const program = await createBrowserProgram();
        program.configureOutput({
          writeOut: (str: string) => io.stdout(str),
          writeErr: (str: string) => io.stderr(str),
        });
        program.exitOverride();
        await program.parseAsync(['node', cliName(), ...args], { from: 'node' });
      }
      return 0;
    } catch (err: unknown) {
      // process.exit() and commander's exitOverride both throw with the status to report.
      const exitCode = exitCodeOf(err);
      if (exitCode !== undefined) return exitCode;
      const message = `Error: ${err instanceof Error ? err.message : String(err)}`;
      io.stderr(stderrIsTTY ? `\x1b[31m${message}\x1b[0m\n` : `${message}\n`);
      return 1;
    } finally {
      restore();
    }
  })();

  return { done, sendInput, kill };
}
