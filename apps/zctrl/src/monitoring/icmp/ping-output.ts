import type { IcmpPingResult } from './icmp.types';

export interface PingMetrics {
  success: boolean;
  reachable: number;
  packet_loss: number;
  packets_sent: number;
  packets_received: number;
  rtt_min: number | null;
  rtt_avg: number | null;
  rtt_max: number | null;
  rtt_mdev: number | null;
  jitter?: number | null;
  error?: string;
}

export interface RttStats {
  rtt_min: number | null;
  rtt_avg: number | null;
  rtt_max: number | null;
  rtt_mdev: number;
  jitter: number | null;
}

const PACKET_RE = /(\d+) packets transmitted, (\d+) (?:packets )?received(?:, \+(\d+) errors)?, ([\d.]+)% packet loss/m;

const RTT_RE = /(?:rtt|round-trip) min\/avg\/max\/(?:mdev|stddev|std-dev) = ([\d.]+)\/([\d.]+)\/([\d.]+)\/([\d.]+) ms/m;

export function canonicalNumeric(value: number): number {
  return Number(value.toFixed(6));
}

function mean(samples: readonly number[]): number {
  let sum = 0;
  for (const s of samples) sum += s;
  return sum / samples.length;
}

function sampleStdev(samples: readonly number[]): number {
  const m = mean(samples);
  let sq = 0;
  for (const s of samples) sq += (s - m) * (s - m);
  return Math.sqrt(sq / (samples.length - 1));
}

export function computeExtendedRttStats(allRtts: readonly number[]): RttStats {
  if (allRtts.length === 0) {
    return { rtt_min: null, rtt_avg: null, rtt_max: null, rtt_mdev: 0, jitter: null };
  }
  const rttMin = allRtts.reduce((min, r) => (r < min ? r : min));
  const rttMax = allRtts.reduce((max, r) => (r > max ? r : max));
  const rttAvg = mean(allRtts);

  let rttMdev: number;
  let jitter: number | null;
  if (allRtts.length > 1) {
    rttMdev = sampleStdev(allRtts);
    const diffs: number[] = [];
    for (let i = 1; i < allRtts.length; i++) {
      diffs.push(Math.abs(Number(allRtts[i]) - Number(allRtts[i - 1])));
    }
    jitter = diffs.length > 0 ? mean(diffs) : 0;
  } else {
    rttMdev = 0;
    jitter = null;
  }

  return {
    rtt_min: canonicalNumeric(rttMin),
    rtt_avg: canonicalNumeric(rttAvg),
    rtt_max: canonicalNumeric(rttMax),
    rtt_mdev: canonicalNumeric(rttMdev),
    jitter: jitter === null ? null : canonicalNumeric(jitter),
  };
}

export function parsePingOutput(output: string, returnCode: number): PingMetrics {
  const metrics: PingMetrics = {
    success: true,
    reachable: 0,
    packet_loss: 100,
    packets_sent: 0,
    packets_received: 0,
    rtt_min: null,
    rtt_avg: null,
    rtt_max: null,
    rtt_mdev: null,
  };

  if (returnCode !== 0 && returnCode !== 1 && returnCode !== 2) {
    metrics.success = false;
    metrics.error = 'Ping command failed';
    return metrics;
  }

  const packetMatch = PACKET_RE.exec(output);
  if (packetMatch) {
    const sent = Number.parseInt(String(packetMatch[1]), 10);
    const received = Number.parseInt(String(packetMatch[2]), 10);
    const loss = Number.parseFloat(String(packetMatch[4]));
    if (Number.isFinite(sent) && Number.isFinite(received) && Number.isFinite(loss)) {
      metrics.packets_sent = sent;
      metrics.packets_received = received;
      metrics.packet_loss = canonicalNumeric(loss);
      if (loss < 100) metrics.reachable = 1;
    }
  }

  const rttMatch = RTT_RE.exec(output);
  if (rttMatch) {
    const min = Number.parseFloat(String(rttMatch[1]));
    const avg = Number.parseFloat(String(rttMatch[2]));
    const max = Number.parseFloat(String(rttMatch[3]));
    const mdev = Number.parseFloat(String(rttMatch[4]));
    if ([min, avg, max, mdev].every(Number.isFinite)) {
      metrics.rtt_min = canonicalNumeric(min);
      metrics.rtt_avg = canonicalNumeric(avg);
      metrics.rtt_max = canonicalNumeric(max);
      metrics.rtt_mdev = canonicalNumeric(mdev);
    }
  }

  return metrics;
}

export function formatPingResponse(metrics: PingMetrics, targetIp: string, extendedMetrics = false): IcmpPingResult {
  if (!metrics.success) {
    return {
      result: 'failure',
      error: metrics.error ?? 'Ping failed',
      target_ip: targetIp,
      metrics: {
        icmpping: 0,
        icmppingloss: 100,
        icmppingsec: null,
        'icmppingsec.min': null,
        'icmppingsec.max': null,
        'icmppingsec.avg': null,
      },
    };
  }

  const toSeconds = (ms: number | null): number | null => (ms === null ? null : canonicalNumeric(ms / 1000));

  const response: IcmpPingResult = {
    result: 'success',
    target_ip: targetIp,
    metrics: {
      icmpping: metrics.reachable,
      icmppingloss: metrics.packet_loss,
      icmppingsec: toSeconds(metrics.rtt_avg),
      'icmppingsec.min': toSeconds(metrics.rtt_min),
      'icmppingsec.max': toSeconds(metrics.rtt_max),
      'icmppingsec.avg': toSeconds(metrics.rtt_avg),
      packets_sent: metrics.packets_sent,
      packets_received: metrics.packets_received,
      rtt_mdev_ms: metrics.rtt_mdev,
    },
  };

  if (extendedMetrics && 'jitter' in metrics && metrics.jitter !== null && metrics.jitter !== undefined) {
    response.metrics.jitter_ms = metrics.jitter;
  }

  return response;
}
