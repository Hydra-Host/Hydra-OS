import { performance } from 'node:perf_hooks';

export const SOL_LOG_TTL = 86400;

export const FLUSH_INTERVAL = 5;
export const FLUSH_BATCH_SIZE = 50;

export function solLogKey(planId: string): string {
  return `sol:logs:${planId}`;
}

export function localIsoTimestamp(date?: Date): string {
  const pad = (n: number, width: number): string => String(n).padStart(width, '0');

  let d: Date;
  let micros: number;
  if (date === undefined) {
    const nowMs = performance.timeOrigin + performance.now();
    const floorMs = Math.floor(nowMs);
    d = new Date(floorMs);
    const subMs = nowMs - floorMs;
    micros = d.getMilliseconds() * 1000 + Math.floor(subMs * 1000);
  } else {
    d = date;
    micros = date.getMilliseconds() * 1000;
  }

  const year = d.getFullYear();
  const month = pad(d.getMonth() + 1, 2);
  const day = pad(d.getDate(), 2);
  const hour = pad(d.getHours(), 2);
  const minute = pad(d.getMinutes(), 2);
  const second = pad(d.getSeconds(), 2);
  const base = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
  if (micros === 0) {
    return base;
  }
  return `${base}.${pad(micros, 6)}`;
}

export function roundTo3(value: number): number {
  return Number(value.toFixed(3));
}
