import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { isRecord } from '@repo/utils';
import { RequestValidationError } from '@ts-rest/nest';
import { Request, Response } from 'express';
import { getErrorMessage } from '../error-utils';

@Catch(HttpException)
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: HttpException, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const status = exception.getStatus();
    const exceptionResponse = exception.getResponse();

    if (exception.cause !== undefined) {
      this.logger.error(`${request.method} ${request.url} -> ${status}: ${getErrorMessage(exception.cause)}`);
    }

    const responseBody: Record<string, unknown> = {
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: request.url,
      message: exception.message,
    };

    // Structured exception bodies (e.g. 409 conflict details) pass through; status stays authoritative
    // and cause (the internal error cause) never reaches the client.
    if (isRecord(exceptionResponse)) {
      for (const [key, value] of Object.entries(exceptionResponse)) {
        if (key !== 'statusCode' && key !== 'cause' && value !== undefined) responseBody[key] = value;
      }
    }

    if (exception instanceof RequestValidationError) {
      responseBody.message = requestValidationMessage(exception);
      for (const key of TS_REST_RESULT_KEYS) delete responseBody[key];
    }

    // A bare `new UnauthorizedException()` (and ts-rest's validation error) carries no `error`; every answer does.
    if (typeof responseBody.error !== 'string') responseBody.error = statusName(status);

    response.status(status).json(responseBody);
  }
}

const TS_REST_RESULT_KEYS = ['paramsResult', 'headersResult', 'queryResult', 'bodyResult'] as const;

function statusName(status: number): string {
  const name = HttpStatus[status];
  if (typeof name !== 'string') return 'Error';
  return name
    .split('_')
    .map((word) => word.charAt(0) + word.slice(1).toLowerCase())
    .join(' ');
}

function requestValidationMessage(exception: RequestValidationError): string {
  const parts: ReadonlyArray<[string, RequestValidationError['body']]> = [
    ['params', exception.pathParams],
    ['headers', exception.headers],
    ['query', exception.query],
    ['body', exception.body],
  ];
  const issues = parts.flatMap(([part, error]) =>
    (error?.issues ?? []).map((issue) => `${[part, ...issue.path].join('.')}: ${issue.message}`),
  );
  return issues.length > 0 ? `Request validation failed: ${issues.join('; ')}` : 'Request validation failed';
}
