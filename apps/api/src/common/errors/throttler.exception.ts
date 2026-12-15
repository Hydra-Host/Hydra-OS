import { HttpException, HttpStatus } from '@nestjs/common';

// The class name and the message are data: the event log stores `429:ThrottlerException` and the 429 body carries the message.
export class ThrottlerException extends HttpException {
  constructor() {
    super('ThrottlerException: Too Many Requests', HttpStatus.TOO_MANY_REQUESTS);
  }
}
