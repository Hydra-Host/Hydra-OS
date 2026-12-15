// Type-level pins for LoggerPort, checked by vitest's typecheck mode (see vitest.config.ts).
import { describe, expectTypeOf, it } from 'vitest';
import { NULL_LOGGER, type LoggerPort } from '../index';

describe('LoggerPort', () => {
  it('has exactly four levels, each taking a message and optional fields and returning void', () => {
    expectTypeOf<keyof LoggerPort>().toEqualTypeOf<'debug' | 'info' | 'warn' | 'error'>();
    expectTypeOf<LoggerPort[keyof LoggerPort]>().parameters.toEqualTypeOf<
      [message: string, fields?: Record<string, unknown>]
    >();
    expectTypeOf<LoggerPort[keyof LoggerPort]>().returns.toBeVoid();
  });

  it('types NULL_LOGGER as the port', () => {
    expectTypeOf(NULL_LOGGER).toEqualTypeOf<LoggerPort>();
  });
});
