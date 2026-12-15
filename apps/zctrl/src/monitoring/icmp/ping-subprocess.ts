import { spawn } from 'node:child_process';

export class SubprocessTimeoutError extends Error {
  override name = 'SubprocessTimeoutError';
}

export interface SubprocessResult {
  stdout: string;
  returnCode: number;
}

export function runSubprocess(argv: readonly [string, ...string[]], timeoutMs: number): Promise<SubprocessResult> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = argv;
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
    }, timeoutMs);
    proc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new SubprocessTimeoutError('subprocess timed out'));
        return;
      }
      const stdout = Buffer.concat(chunks).toString('utf-8');
      const returnCode = code !== null ? code : signal !== null ? -1 : 0;
      resolve({ stdout, returnCode });
    });
  });
}
