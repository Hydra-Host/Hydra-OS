// Pins the no-op NULL_LOGGER and a swappable LoggerPort implementation; logger-port.test-d.ts pins the type shape.
import { describe, expect, it, vi } from 'vitest';
import { NULL_LOGGER, type LoggerPort } from '../index';

const LEVELS: ReadonlyArray<keyof LoggerPort> = ['debug', 'info', 'warn', 'error'];

describe('NULL_LOGGER', () => {
  it.each(LEVELS)('%s returns undefined with and without fields', (level) => {
    expect(NULL_LOGGER[level]('message')).toBeUndefined();
    expect(NULL_LOGGER[level]('message', { deviceId: 'dev-1', attempt: 2 })).toBeUndefined();
  });

  it.each(LEVELS)('%s leaves the fields object untouched', (level) => {
    const fields = { deviceId: 'dev-1' };
    NULL_LOGGER[level]('message', fields);
    expect(fields).toEqual({ deviceId: 'dev-1' });
  });

  it('exposes exactly the four levels', () => {
    expect(Object.keys(NULL_LOGGER).sort()).toEqual([...LEVELS].sort());
  });
});

describe('LoggerPort', () => {
  it('accepts a recording implementation that callers can swap in for NULL_LOGGER', () => {
    const calls: Array<[string, string, Record<string, unknown> | undefined]> = [];
    const recorder: LoggerPort = {
      debug: (message, fields) => void calls.push(['debug', message, fields]),
      info: (message, fields) => void calls.push(['info', message, fields]),
      warn: (message, fields) => void calls.push(['warn', message, fields]),
      error: (message, fields) => void calls.push(['error', message, fields]),
    };
    const emit = (logger: LoggerPort): void => logger.warn('slow BMC', { ms: 1200 });

    emit(NULL_LOGGER);
    emit(recorder);

    expect(calls).toEqual([['warn', 'slow BMC', { ms: 1200 }]]);
  });

  it('NULL_LOGGER methods are safe to call as detached callbacks', () => {
    const spy = vi.fn(NULL_LOGGER.error);
    spy('detached');
    expect(spy).toHaveReturnedWith(undefined);
  });
});
