// Proves the hub's own throttle exception keeps the class name, message and status that responses and the event log record.
import { HttpException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { ThrottlerException } from '../throttler.exception';

describe('ThrottlerException', () => {
  it('keeps the name, the message and the status of the @nestjs/throttler exception it replaces', () => {
    const exception = new ThrottlerException();

    expect(exception).toBeInstanceOf(HttpException);
    expect(exception.constructor.name).toBe('ThrottlerException');
    expect(exception.name).toBe('ThrottlerException');
    expect(exception.message).toBe('ThrottlerException: Too Many Requests');
    expect(exception.getStatus()).toBe(429);
    expect(exception.getResponse()).toBe('ThrottlerException: Too Many Requests');
  });
});
