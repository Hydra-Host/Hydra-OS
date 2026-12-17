import { CLI_NAMES } from '@repo/cli-core/cli-name';
import { z } from 'zod';

// Protocol markers for the browser-to-host API transport: null-delimited JSON payloads in the VM
// console's output/input. BROKKR_CMD runs the full CLI in the browser; BROKKR_REQ makes one API call.
export const REQUEST_START = '\x00BROKKR_REQ:';
export const REQUEST_END = '\x00';
export const COMMAND_START = '\x00BROKKR_CMD:';
export const COMMAND_END = '\x00';
export const RESPONSE_START = '\x00BROKKR_RES:';
export const RESPONSE_END = '\x00';

/** BROKKR_CMD payload from the guest shell wrapper. Args are base64 per element (bash
 * can't JSON-escape arbitrary control characters portably); `id` names the result files and
 * `name` is the command the guest typed. */
export const CommandPayloadSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9]{1,64}$/),
  name: z.enum(CLI_NAMES),
  args64: z.array(z.string()),
  tty: z.object({ stdout: z.boolean(), stderr: z.boolean() }),
});

export type CommandPayload = z.infer<typeof CommandPayloadSchema>;

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CommandResultDevice {
  writeFile: (path: string, content: Uint8Array) => Promise<void>;
}

/** Hands a finished command back to the guest wrapper. `.rc` goes last: the wrapper
 * polls for it, then copies `.out` to its stdout and `.err` to its stderr. */
export async function writeCommandResult(
  device: CommandResultDevice,
  id: string,
  result: CommandResult,
): Promise<void> {
  const encoder = new TextEncoder();
  await device.writeFile(`/${id}.out`, encoder.encode(result.stdout));
  await device.writeFile(`/${id}.err`, encoder.encode(result.stderr));
  await device.writeFile(`/${id}.rc`, encoder.encode(String(result.exitCode)));
}

export function normalizeApiPath(url: string): string {
  const raw = url.startsWith('/') ? url : '/' + url;
  // Resolve '.'/'..' BEFORE the prefix checks: fetch() resolves dot segments after the prefix is
  // prepended, so '../../admin' would escape /api/v1; the throwaway base neutralizes '//host/x' too.
  const resolved = new URL(raw, 'https://bridge.invalid');
  let path = resolved.pathname;
  if (path === '/api/v1' || path.startsWith('/api/v1/')) {
    // already correct
  } else if (path.startsWith('/api/')) {
    path = '/api/v1' + path.slice(4);
  } else {
    path = '/api/v1' + path;
  }
  return path + resolved.search;
}

export async function makeApiRequest(requestJson: string): Promise<{ status: number; body: string }> {
  try {
    const { method, url, body, headers: reqHeaders } = JSON.parse(requestJson);
    const apiPath = normalizeApiPath(url);

    const fetchOptions: RequestInit = {
      method: method.toUpperCase(),
      headers: {
        'Content-Type': 'application/json',
        ...(reqHeaders && typeof reqHeaders === 'object' ? reqHeaders : {}),
      },
      credentials: 'include',
    };

    if (body && method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD') {
      fetchOptions.body = typeof body === 'string' ? body : JSON.stringify(body);
    }

    const response = await fetch(apiPath, fetchOptions);
    const responseText = await response.text();
    return { status: response.status, body: responseText };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return { status: 500, body: JSON.stringify({ error: message }) };
  }
}

export function formatApiOutput(status: number, body: string): string {
  const isSuccess = status >= 200 && status < 300;
  const color = isSuccess ? '\x1b[32m' : '\x1b[31m';
  const icon = isSuccess ? '\u2713' : '\u2717';

  let formatted = body;
  try {
    formatted = JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    formatted = body;
  }

  return `${color}${icon} HTTP ${status}\x1b[0m\n\n${formatted}\n`;
}
