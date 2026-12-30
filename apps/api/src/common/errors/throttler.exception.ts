import { HttpException, HttpStatus } from '@nestjs/common';

export interface ThrottleDetails {
  limit: number;
  windowSeconds: number;
  retryAfterSeconds: number;
  /** True only for the first refused hit of a window. */
  firstRefusal: boolean;
}

// The class name and the message are data: the event log stores `429:ThrottlerException` and the 429 body carries the message.
export class ThrottlerException extends HttpException {
  constructor(readonly details?: ThrottleDetails) {
    super('ThrottlerException: Too Many Requests', HttpStatus.TOO_MANY_REQUESTS);
  }
}
