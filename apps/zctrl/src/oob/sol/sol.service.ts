import { Injectable } from '@nestjs/common';

import { REDACTED } from '@repo/utils';

import { getErrorMessage } from '../../common/error-utils';
import { validateIp, validateUsername } from '../ipmi/validation.js';

import {
  coerceOptionalString,
  coercePort,
  coerceStringList,
  coerceTimeout,
  coerceTimeoutStrict,
} from './sol-config-coerce.js';
import { FLUSH_BATCH_SIZE, FLUSH_INTERVAL, localIsoTimestamp, roundTo3, SOL_LOG_TTL, solLogKey } from './sol-log.js';
import {
  createConsoleRedactor,
  CUT_CONTEXT_CHARS,
  endsInOpenSecret,
  isCutRedactionSafe,
  redactConsoleLine,
} from './sol-redaction';
import type {
  DeactivateSessionParams,
  MonitorSessionParams,
  ProbeForTokensParams,
  ScanStreamParams,
  SOLServiceDeps,
} from './sol-service.types.js';
import {
  codePointLength,
  countChar,
  decodeUtf8Ignore,
  detectSolKeyword,
  processControlChars,
  sliceCodePointsTail,
} from './sol-text.js';
import type {
  IPMIDevice,
  SolCache,
  SolCipherFn,
  SolDeactivateFn,
  SolLogger,
  SolPingFn,
  SolStream,
  SolStreamFactory,
} from './sol.types';

const SOL_OPERATIONAL_BANNER = '[SOL Session operational.';
// A console line without a newline must not reach the screen unbounded.
const MAX_CONSOLE_LINE_CHARS = 8192;
const LINE_CUT_WINDOW_CHARS = 256;
// ipmitool block-buffers the banner on a piped stdout, but right after it reports on stderr that the
// non-tty stdin cannot enter raw mode, so either line marks an open session.
const SOL_OPEN_MARKERS = [SOL_OPERATIONAL_BANNER, 'tcgetattr:'];

export { localIsoTimestamp, SOL_LOG_TTL, solLogKey } from './sol-log.js';
export { decodeUtf8Ignore, detectSolKeyword, processBackspaces, processControlChars } from './sol-text.js';

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

interface LineCut {
  cut: number;
  // false for the last-resort cut, which no screen vouched for
  safe: boolean;
}

function lastResortCut(text: string): LineCut {
  return {
    cut: isHighSurrogate(text.charCodeAt(MAX_CONSOLE_LINE_CHARS - 1))
      ? MAX_CONSOLE_LINE_CHARS - 1
      : MAX_CONSOLE_LINE_CHARS,
    safe: false,
  };
}

// Prefers a whitespace cut, then any cut, that screens the same as the text around it; the last resort is the limit.
function consoleLineCut(text: string): LineCut {
  const windowStart = MAX_CONSOLE_LINE_CHARS - LINE_CUT_WINDOW_CHARS;
  for (let i = MAX_CONSOLE_LINE_CHARS - 1; i >= windowStart; i -= 1) {
    if (/\s/.test(text.charAt(i)) && isCutRedactionSafe(text, i + 1)) {
      return { cut: i + 1, safe: true };
    }
  }
  for (let cut = MAX_CONSOLE_LINE_CHARS; cut > windowStart; cut -= 1) {
    if (!isHighSurrogate(text.charCodeAt(cut - 1)) && isCutRedactionSafe(text, cut)) {
      return { cut, safe: true };
    }
  }
  return lastResortCut(text);
}

export type { DeactivateSessionParams, MonitorSessionParams, ProbeForTokensParams, ScanStreamParams, SOLServiceDeps };

@Injectable()
export class SOLService {
  private readonly jobId: string;
  private readonly cache: SolCache;
  private readonly getCipher: SolCipherFn;
  private readonly solDeactivateFn: SolDeactivateFn;
  private readonly pingFn: SolPingFn;
  private readonly streamFactory: SolStreamFactory;
  private readonly logger: SolLogger;
  private readonly nowFn: () => number;

  constructor(jobId: string, deps: SOLServiceDeps) {
    this.jobId = jobId;
    this.cache = deps.cache;
    this.getCipher = deps.getCipher;
    this.solDeactivateFn = deps.solDeactivateFn;
    this.pingFn = deps.pingFn;
    this.streamFactory = deps.streamFactory;
    this.logger = deps.logger;
    this.nowFn = deps.nowFn ?? (() => Number(process.hrtime.bigint()) / 1e9);
  }

  private async flushLogsToRedis(planId: string, entries: readonly Record<string, string>[]): Promise<void> {
    if (entries.length === 0) {
      return;
    }

    const key = solLogKey(planId);
    try {
      const serialized = entries.map((e) => JSON.stringify(e));
      await this.cache.rpush(key, serialized, this.jobId);
      await this.cache.expire(key, SOL_LOG_TTL, this.jobId);
    } catch (e) {
      await this.logger.warning(`Failed to flush SOL logs to Redis: ${getErrorMessage(e)}`, {
        jobId: this.jobId,
      });
    }
  }

  async scanStream(params: ScanStreamParams): Promise<Record<string, unknown>> {
    const { tokens, stream, timeout, signal, onReady } = params;
    const start = this.nowFn();
    let buffer = '';
    let ready = false;
    let linesSeen = 0;
    const matches: { token: string; at_seconds: number }[] = [];
    const seenTokens = new Set<string>();
    const maxTokenLen = tokens.length > 0 ? Math.max(...tokens.map((t) => t.length)) : 0;
    let error: string | null = null;

    try {
      for await (const chunk of stream) {
        if (this.nowFn() - start > timeout || signal?.aborted) {
          break;
        }

        const decoded = decodeUtf8Ignore(chunk);
        buffer += decoded;
        linesSeen += countChar(decoded, '\n');
        if (!ready && SOL_OPEN_MARKERS.some((marker) => buffer.includes(marker))) {
          ready = true;
          onReady?.();
        }

        const positions: [number, string][] = [];
        for (const token of tokens) {
          if (seenTokens.has(token)) {
            continue;
          }
          const idx = buffer.indexOf(token);
          if (idx >= 0) {
            positions.push([idx, token]);
          }
        }
        positions.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
        const nowS = roundTo3(this.nowFn() - start);
        for (const [, token] of positions) {
          matches.push({ token, at_seconds: nowS });
          seenTokens.add(token);
        }

        if (matches.length > 0) {
          break;
        }

        const cap = maxTokenLen * 4;
        if (cap > 0 && codePointLength(buffer) > cap) {
          buffer = sliceCodePointsTail(buffer, maxTokenLen * 2);
        }
      }
    } catch (exc) {
      error = getErrorMessage(exc);
    }

    return {
      matches,
      lines_seen: linesSeen,
      duration_seconds: roundTo3(this.nowFn() - start),
      error,
    };
  }

  private async resolveIpmiDevice(
    ipAddress: string,
    username: string,
    password: string,
    port: unknown = 623,
    deviceId: string | null = null,
  ): Promise<IPMIDevice> {
    const validatedIp = validateIp(ipAddress);
    const validatedUsername = validateUsername(username);
    const base: IPMIDevice = {
      ip: validatedIp,
      username: validatedUsername,
      password,
      port: coercePort(port),
      cipher: null,
      jobId: this.jobId,
    };
    const cipher = await this.getCipher(base, deviceId);
    return { ...base, cipher };
  }

  async probeForTokens(params: ProbeForTokensParams): Promise<Record<string, unknown>> {
    const { ipAddress, username, password, tokens } = params;
    // Port coercion must stay lazy so a bad port surfaces through the try/catch envelopes below.
    const port = params.port;
    const deviceId = coerceOptionalString(params.deviceId);

    await this.logger.info(
      `Starting SOL token probe for ${ipAddress} (${tokens.length} tokens, timeout=${String(params.timeout)}s)`,
      { jobId: this.jobId },
    );

    await this.deactivateSession({ ipAddress, username, password, port, deviceId });

    let inner: SolStream | null = null;
    const resolveDevice = () => this.resolveIpmiDevice(ipAddress, username, password, port, deviceId);
    const createStream = (device: IPMIDevice) => this.streamFactory(device);
    const deferred: SolStream = (async function* deferredStream() {
      const device = await resolveDevice();
      inner = createStream(device);
      yield* inner;
    })();

    let result: Record<string, unknown>;
    try {
      const timeout = coerceTimeoutStrict(params.timeout);
      try {
        result = await this.scanStream({
          tokens,
          stream: deferred,
          timeout,
          signal: params.signal,
          onReady: params.onReady,
        });
      } finally {
        if (inner !== null) {
          await inner.return(undefined);
        }
        await deferred.return(undefined);
      }
    } catch (e) {
      const msg = getErrorMessage(e);
      await this.logger.warning(`SOL token probe error: ${msg}`, { jobId: this.jobId });
      result = { matches: [], lines_seen: 0, duration_seconds: 0.0, error: msg };
    } finally {
      await this.deactivateSession({ ipAddress, username, password, port, deviceId });
    }

    const matchesRaw = result['matches'];
    const matchCount = Array.isArray(matchesRaw) ? matchesRaw.length : 0;
    await this.logger.info(`SOL token probe complete for ${ipAddress}: ${matchCount} matches`, {
      jobId: this.jobId,
    });

    return result;
  }

  async deactivateSession(params: DeactivateSessionParams): Promise<Record<string, unknown>> {
    const { ipAddress, username, password } = params;
    const deviceId = coerceOptionalString(params.deviceId);

    try {
      const port = coercePort(params.port);
      const device = await this.resolveIpmiDevice(ipAddress, username, password, port, deviceId);
      await this.logger.info('Deactivating existing SOL session', { jobId: this.jobId });
      const result = await this.solDeactivateFn(device);
      if (result.timedOut) {
        await this.logger.warning('SOL deactivation timed out', { jobId: this.jobId });
      }
      return { deactivated: true };
    } catch (e) {
      const msg = getErrorMessage(e);
      await this.logger.warning(`SOL deactivation error (non-fatal): ${msg}`, {
        jobId: this.jobId,
      });
      return { deactivated: false, error: msg };
    }
  }

  async monitorSession(params: MonitorSessionParams): Promise<Record<string, unknown>> {
    const { planId, ipAddress, username, password } = params;
    const port = coercePort(params.port);
    const timeout = coerceTimeout(params.timeout);
    const passStrings = coerceStringList(params.passStrings, [' login:']);
    const failStrings = coerceStringList(params.failStrings, ['timeout', 'grub>']);
    const deviceId = coerceOptionalString(params.deviceId);

    const pingResult = (await this.pingFn(ipAddress, port, this.jobId)) as unknown;
    const pingFailed =
      pingResult === false ||
      (typeof pingResult === 'object' &&
        pingResult !== null &&
        (pingResult as Record<string, unknown>)['result'] === 'failure');
    if (pingFailed) {
      await this.logger.warning(`BMC ${ipAddress} unreachable, skipping SOL session`, {
        jobId: this.jobId,
      });
      return { detected: false, log_count: 0, skipped: true, reason: 'BMC unreachable' };
    }

    const device = await this.resolveIpmiDevice(ipAddress, username, password, port, deviceId);

    const timeoutLogStr = Number.isFinite(timeout) ? `${timeout}` : 'None';
    await this.logger.info(`Starting SOL session for ${ipAddress}, timeout=${timeoutLogStr}s`, {
      jobId: this.jobId,
    });

    let buffer = '';
    let pendingEntries: Record<string, string>[] = [];
    let totalLogCount = 0;
    let lastFlushTime = this.nowFn();

    pendingEntries.push({
      timestamp: localIsoTimestamp(),
      message: 'BEGIN LOG COLLECTION',
    });

    let detected: boolean | null = null;
    const keywordOverlap = Math.max(1, ...passStrings.map((k) => k.length), ...failStrings.map((k) => k.length)) - 1;
    let pieceTail = '';
    // once a cut may have split a secret from its key, or ends inside a quoted value, the rest of the line is masked
    let lineMasked = false;
    const redactor = createConsoleRedactor();
    const stream: SolStream = this.streamFactory(device);
    const handleLine = async (line: string): Promise<boolean> => {
      const processed = processControlChars(line);
      if (processed.trim() === '') {
        return false;
      }
      const trimmed = processed.trim();
      const redacted = redactor.redact(trimmed);
      const message = lineMasked ? REDACTED : redacted;
      const masked = redacted !== trimmed;
      lineMasked ||= masked && redacted !== redactConsoleLine(trimmed);
      if (!processed.includes(SOL_OPERATIONAL_BANNER)) {
        pendingEntries.push({
          timestamp: localIsoTimestamp(),
          message,
        });
        totalLogCount += 1;
      }
      await this.logger.info(message, {
        jobId: this.jobId,
        appClassName: 'sol-logs',
      });
      return masked;
    };
    const handlePiece = async (text: string, { cut, safe }: LineCut): Promise<void> => {
      lineMasked ||= !safe || endsInOpenSecret(processControlChars(text.slice(0, cut)));
      const masked = await handleLine(text.slice(0, cut));
      lineMasked ||= masked && !isCutRedactionSafe(text, cut, 0);
    };
    const handleText = async (text: string): Promise<void> => {
      let rest = text;
      while (rest.length > MAX_CONSOLE_LINE_CHARS) {
        const lineCut = lineMasked ? lastResortCut(rest) : consoleLineCut(rest);
        await handlePiece(rest, lineCut);
        rest = rest.slice(lineCut.cut);
      }
      await handleLine(rest);
      lineMasked = false;
    };

    try {
      await this.logger.info('SOL session activated, monitoring output', { jobId: this.jobId });
      let lastActivity = this.nowFn();

      while (true) {
        try {
          const next = await stream.next();
          if (next.done === true) {
            break;
          }
          const output = next.value;
          if (output.length === 0) {
            if (this.nowFn() - lastActivity > timeout) {
              await this.logger.warning('SOL session timed out', { jobId: this.jobId });
              detected = false;
              break;
            }
            continue;
          }

          const decoded = decodeUtf8Ignore(output);
          buffer += decoded;

          if (decoded.includes('\n')) {
            pieceTail = '';
          }
          while (buffer.includes('\n')) {
            const splitIdx = buffer.indexOf('\n');
            const line = buffer.slice(0, splitIdx);
            buffer = buffer.slice(splitIdx + 1);
            await handleText(line);
          }

          let pieceResult: 'pass' | 'fail' | null = null;
          while (buffer.length > MAX_CONSOLE_LINE_CHARS + CUT_CONTEXT_CHARS) {
            const lineCut = lineMasked ? lastResortCut(buffer) : consoleLineCut(buffer);
            const piece = buffer.slice(0, lineCut.cut);
            const whole = buffer;
            buffer = buffer.slice(lineCut.cut);
            const processedPiece = processControlChars(piece);
            const found = detectSolKeyword(pieceTail + processedPiece, passStrings, failStrings);
            if (found === 'pass' || pieceResult === null) {
              pieceResult = found ?? pieceResult;
            }
            const joined = pieceTail + processedPiece;
            pieceTail = joined.slice(Math.max(0, joined.length - keywordOverlap));
            await handlePiece(whole, lineCut);
          }

          lastActivity = this.nowFn();
          const processedBuffer = processControlChars(buffer);

          const keywordResult =
            pieceResult === 'pass'
              ? pieceResult
              : (detectSolKeyword(pieceTail + processedBuffer, passStrings, failStrings) ?? pieceResult);
          if (keywordResult === 'pass') {
            await this.logger.info('Pass condition detected', { jobId: this.jobId });
            detected = true;
            break;
          }
          if (keywordResult === 'fail') {
            await this.logger.info('Fail condition detected', { jobId: this.jobId });
            detected = false;
            break;
          }

          const now = this.nowFn();
          if (pendingEntries.length >= FLUSH_BATCH_SIZE || now - lastFlushTime >= FLUSH_INTERVAL) {
            await this.flushLogsToRedis(planId, pendingEntries);
            pendingEntries = [];
            lastFlushTime = now;
          }
        } catch (e) {
          await this.logger.error(`Error reading SOL output: ${getErrorMessage(e)}`, {
            jobId: this.jobId,
          });
          detected = false;
          break;
        }
      }
    } finally {
      await handleText(buffer);

      pendingEntries.push({
        timestamp: localIsoTimestamp(),
        message: 'END LOG COLLECTION',
      });

      await this.flushLogsToRedis(planId, pendingEntries);

      try {
        await stream.return(undefined);
      } catch (e) {
        await this.logger.debug(`Cleaning up SOL stream: ${getErrorMessage(e)}`, {
          jobId: this.jobId,
        });
      }
    }

    if (detected === null) {
      detected = false;
    }

    await this.logger.info(`SOL session complete: detected=${String(detected)}, log_count=${totalLogCount}`, {
      jobId: this.jobId,
    });

    return {
      detected,
      log_count: totalLogCount,
    };
  }
}

export async function createSolService(jobId: string, deps: SOLServiceDeps): Promise<SOLService> {
  return new SOLService(jobId, deps);
}
