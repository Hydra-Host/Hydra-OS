import { isIP } from 'node:net';
import { getErrorMessage } from '../../common/error-utils';

import { Injectable } from '@nestjs/common';
import { isRecord, sleep } from '@repo/utils';

import { logDebug, logError, logWarning } from '../../core/logging/zctrl-logger';
import type {
  IcmpBatchPingTestArgs,
  IcmpPingBatchResult,
  IcmpPingResult,
  IcmpPingTestArgs,
  IcmpService as IcmpServiceContract,
} from './icmp.types';

import { IcmpMonitoringError } from './icmp.types';
import { pingBinary, pingWaitArg } from './ping-binary';
import {
  canonicalNumeric,
  computeExtendedRttStats,
  formatPingResponse,
  parsePingOutput,
  type PingMetrics,
} from './ping-output';
import { runSubprocess, SubprocessTimeoutError } from './ping-subprocess';

export { pingBinary, resetPingBinary, resolvePingBinary } from './ping-binary';
export { computeExtendedRttStats, formatPingResponse, parsePingOutput } from './ping-output';
export type { PingMetrics, RttStats } from './ping-output';
export { IcmpMonitoringError };

export interface BatchPingTarget {
  ip: string;
  count?: number;
  timeout?: number;
  packet_size?: number;
}

export interface BatchPingResultSuccess {
  ip: string;
  status: 'success';
  metrics: {
    icmpping: number;
    icmppingloss: number;
    icmppingsec: number | null;
    'icmppingsec.min': number | null;
    'icmppingsec.max': number | null;
    'icmppingsec.avg': number | null;
  };
}

export interface BatchPingResultFailure {
  ip: string;
  status: 'failure' | 'error';
  error: string;
}

export type BatchPingResult = BatchPingResultSuccess | BatchPingResultFailure;

export interface BatchPingResponse {
  total_targets: number;
  successful: number;
  failed: number;
  results: BatchPingResult[];
}

const DANGEROUS_CHARS = new Set([';', '&', '|', '`', '$', '(', ')', '{', '}', '<', '>', '\n', '\r', '"', "'", '\\']);

const HOSTNAME_RE = /^[a-zA-Z0-9.-]+$/;

const PER_PACKET_RTT_RE = /time=([\d.]+) ms/;

function toInt(value: unknown): number | null {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Math.trunc(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return null;
    return n;
  }
  return null;
}

@Injectable()
export class IcmpService implements IcmpServiceContract {
  private readonly jobId: string;

  constructor(jobId = '') {
    this.jobId = jobId;
  }

  validateIpAddress(ipString: string): string {
    if (!ipString) {
      throw new Error('IP address cannot be empty');
    }
    const trimmed = ipString.trim();
    for (const ch of trimmed) {
      if (DANGEROUS_CHARS.has(ch)) {
        throw new Error('IP address contains invalid characters');
      }
    }
    if (isIP(trimmed) !== 0) {
      return trimmed;
    }
    if (!HOSTNAME_RE.test(trimmed)) {
      throw new Error('Invalid hostname format');
    }
    if (trimmed.length > 253) {
      throw new Error('Hostname too long');
    }
    if (trimmed.startsWith('-') || trimmed.endsWith('-')) {
      throw new Error('Hostname cannot start or end with hyphen');
    }
    if (trimmed.includes('..')) {
      throw new Error('Invalid hostname format');
    }
    return trimmed;
  }

  validatePingParameters(
    count: unknown,
    timeout: unknown,
    packetSize: unknown,
    interval: unknown,
  ): [number, number, number, number] {
    const c = toInt(count);
    if (c === null) throw new Error('Invalid count value');
    if (c < 1 || c > 100) throw new Error('Count must be between 1 and 100');

    const t = toInt(timeout);
    if (t === null) throw new Error('Invalid timeout value');
    if (t < 1 || t > 30) throw new Error('Timeout must be between 1 and 30 seconds');

    const p = toInt(packetSize);
    if (p === null) throw new Error('Invalid packet size value');
    if (p < 0 || p > 65507) throw new Error('Packet size must be between 0 and 65507 bytes');

    const i = toInt(interval);
    if (i === null) throw new Error('Invalid interval value');
    if (i < 0 || i > 10000) throw new Error('Interval must be between 0 and 10000 milliseconds');

    return [c, t, p, i];
  }

  parsePingOutput(output: string, returnCode: number): PingMetrics {
    return parsePingOutput(output, returnCode);
  }

  formatPingResponse(metrics: PingMetrics, targetIp: string, extendedMetrics = false): IcmpPingResult {
    return formatPingResponse(metrics, targetIp, extendedMetrics);
  }

  async runPingCommandSecure(ip: string, count: number, timeout: number, packetSize: number): Promise<PingMetrics> {
    const command: [string, ...string[]] = [
      'timeout',
      '--preserve-status',
      `${timeout * count + 1}s`,
      pingBinary(),
      '-c',
      String(count),
      '-W',
      pingWaitArg(timeout),
      '-s',
      String(packetSize),
      '-q',
      ip,
    ];

    logDebug(
      `Executing ping command for IP: ${ip} - count: ${count}, timeout: ${timeout}, packet_size: ${packetSize}`,
      { jobId: this.jobId },
    );
    logDebug(`Running ping command for IP: ${ip}`, { jobId: this.jobId });

    const fail = (error: string): PingMetrics => ({
      success: false,
      reachable: 0,
      packet_loss: 100,
      packets_sent: 0,
      packets_received: 0,
      rtt_min: null,
      rtt_avg: null,
      rtt_max: null,
      rtt_mdev: null,
      error,
    });

    try {
      const { stdout, returnCode } = await runSubprocess(command, (timeout * count + 2) * 1000);
      let output = stdout;
      if (output.length > 10000) {
        output = output.slice(0, 10000) + '\n... (truncated)';
      }
      logDebug(`Ping command completed with return code: ${returnCode}, parsing output`, { jobId: this.jobId });
      const metrics = parsePingOutput(output, returnCode);
      logDebug(`Ping metrics parsed: reachable=${metrics.reachable}, packet_loss=${metrics.packet_loss}%`, {
        jobId: this.jobId,
      });
      logDebug(`Ping completed for ${ip}, reachable: ${metrics.reachable}`, {
        jobId: this.jobId,
      });
      return metrics;
    } catch (error) {
      if (error instanceof SubprocessTimeoutError) {
        logError(`Ping command timed out for ${ip}`, { jobId: this.jobId });
        return fail('Command timed out');
      }
      logError(`Ping command failed for ${ip}: ${getErrorMessage(error)}`, {
        jobId: this.jobId,
      });
      return fail('Internal error');
    }
  }

  async runExtendedPingSecure(
    ip: string,
    count: number,
    timeout: number,
    packetSize: number,
    interval: number,
  ): Promise<PingMetrics> {
    const allRtts: number[] = [];
    let totalSent = 0;
    let totalReceived = 0;
    const actualCount = Math.min(count, 20);

    for (let i = 0; i < actualCount; i++) {
      const command: [string, ...string[]] = [
        'timeout',
        '--preserve-status',
        `${timeout + 1}s`,
        pingBinary(),
        '-c',
        '1',
        '-W',
        pingWaitArg(timeout),
        '-s',
        String(packetSize),
        ip,
      ];

      try {
        const { stdout, returnCode } = await runSubprocess(command, (timeout + 2) * 1000);
        totalSent += 1;
        const rttMatch = PER_PACKET_RTT_RE.exec(stdout);
        if (rttMatch && returnCode === 0) {
          const value = Number.parseFloat(rttMatch[1]);
          if (Number.isFinite(value) && value >= 0 && value <= 10000) {
            allRtts.push(value);
            totalReceived += 1;
          }
        }
        if (interval > 0 && i < actualCount - 1) {
          await sleep(Math.min(interval / 1000, 1) * 1000);
        }
      } catch (error) {
        if (error instanceof SubprocessTimeoutError) {
          logWarning(`Individual ping ${i + 1} timed out`, { jobId: this.jobId });
        } else {
          logWarning(`Individual ping ${i + 1} failed: ${getErrorMessage(error)}`, {
            jobId: this.jobId,
          });
        }
        continue;
      }
    }

    const packetLoss = totalSent > 0 ? ((totalSent - totalReceived) / totalSent) * 100 : 100;
    const stats = computeExtendedRttStats(allRtts);

    return {
      success: true,
      reachable: totalReceived > 0 ? 1 : 0,
      packet_loss: packetLoss,
      packets_sent: totalSent,
      packets_received: totalReceived,
      rtt_min: stats.rtt_min,
      rtt_avg: stats.rtt_avg,
      rtt_max: stats.rtt_max,
      rtt_mdev: stats.rtt_mdev,
      jitter: stats.jitter,
    };
  }

  async executePingTest(args: IcmpPingTestArgs): Promise<IcmpPingResult> {
    const { ip, count = 5, timeout = 3, packetSize = 56, interval = 1000, extendedMetrics = false } = args;
    logDebug(`Starting ping test for IP: ${ip} with extended_metrics: ${extendedMetrics}`, {
      jobId: this.jobId,
    });
    const validatedIp = this.validateIpAddress(ip);
    const [c, t, p, iv] = this.validatePingParameters(count, timeout, packetSize, interval);
    logDebug(`Parameters validated: ip=${validatedIp}, count=${c}, timeout=${t}, packet_size=${p}, interval=${iv}`, {
      jobId: this.jobId,
    });

    try {
      const metrics = extendedMetrics
        ? await this.runExtendedPingSecure(validatedIp, c, t, p, iv)
        : await this.runPingCommandSecure(validatedIp, c, t, p);
      return formatPingResponse(metrics, validatedIp, extendedMetrics);
    } catch (error) {
      logError(`Ping test failed: ${getErrorMessage(error)}`, { jobId: this.jobId });
      throw new Error('Internal error during ping test');
    }
  }

  async executeBatchPingTest(args: IcmpBatchPingTestArgs): Promise<IcmpPingBatchResult> {
    const { targets, defaultCount = 5, defaultTimeout = 3, defaultPacketSize = 56 } = args;
    if (targets.length > 50) {
      throw new Error('Maximum 50 targets per batch');
    }

    const [dCount, dTimeout, dPacketSize] = this.validatePingParameters(
      defaultCount,
      defaultTimeout,
      defaultPacketSize,
      1000,
    );

    const tasks: Array<{ ip: string; promise: Promise<PingMetrics> }> = [];
    for (const target of targets.slice(0, 50)) {
      if (!isRecord(target) || !('ip' in target)) {
        logWarning(`Skipping invalid target: ${JSON.stringify(target)}`, {
          jobId: this.jobId,
        });
        continue;
      }
      try {
        const ip = this.validateIpAddress(String(target.ip));
        const [c, t, p] = this.validatePingParameters(
          target.count ?? dCount,
          target.timeout ?? dTimeout,
          target.packet_size ?? dPacketSize,
          1000,
        );
        tasks.push({ ip, promise: this.runPingCommandSecure(ip, c, t, p) });
      } catch (error) {
        logWarning(`Skipping target due to validation error: ${getErrorMessage(error)}`, {
          jobId: this.jobId,
        });
        continue;
      }
    }

    const maxConcurrent = 10;
    const results: BatchPingResult[] = [];

    for (let i = 0; i < tasks.length; i += maxConcurrent) {
      const batch = tasks.slice(i, i + maxConcurrent);
      const settled = await Promise.allSettled(batch.map((t) => t.promise));
      for (let j = 0; j < batch.length; j++) {
        const { ip } = batch[j];
        const res = settled[j];
        if (res.status === 'rejected') {
          results.push({ ip, status: 'error', error: 'Execution failed' });
          continue;
        }
        const value = res.value;
        if (value.success) {
          const toSeconds = (ms: number | null): number | null => (ms === null ? null : canonicalNumeric(ms / 1000));
          results.push({
            ip,
            status: 'success',
            metrics: {
              icmpping: value.reachable,
              icmppingloss: value.packet_loss,
              icmppingsec: toSeconds(value.rtt_avg),
              'icmppingsec.min': toSeconds(value.rtt_min),
              'icmppingsec.max': toSeconds(value.rtt_max),
              'icmppingsec.avg': toSeconds(value.rtt_avg),
            },
          });
        } else {
          results.push({ ip, status: 'failure', error: value.error ?? 'Ping failed' });
        }
      }
    }

    return {
      total_targets: results.length,
      successful: results.filter((r) => r.status === 'success').length,
      failed: results.filter((r) => r.status !== 'success').length,
      results: results.map((r) => ({ ...r }) as Record<string, unknown>),
    };
  }
}

export function createIcmpService(jobId = ''): IcmpService {
  return new IcmpService(jobId);
}
