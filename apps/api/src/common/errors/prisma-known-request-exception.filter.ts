import { ArgumentsHost, Catch, ExceptionFilter, HttpStatus, Logger } from '@nestjs/common';
import { DATABASE_UNREACHABLE_CODES, Prisma } from '@repo/database';
import { Request, Response } from 'express';
import { getErrorMessage } from '../error-utils';

type MappedPrismaError = { status: HttpStatus; message: string };

const INVALID_INPUT: MappedPrismaError = { status: HttpStatus.BAD_REQUEST, message: 'Invalid request parameters' };

const UNMAPPED: MappedPrismaError = { status: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Internal server error' };

const CODE_STATUS: Record<string, MappedPrismaError> = {
  P2000: { status: HttpStatus.BAD_REQUEST, message: 'A value is too long for its field' },
  P2002: { status: HttpStatus.CONFLICT, message: 'Resource already exists' },
  P2003: { status: HttpStatus.CONFLICT, message: 'Request conflicts with a related resource' },
  P2020: { status: HttpStatus.BAD_REQUEST, message: 'A value is out of the allowed range' },
  P2023: { status: HttpStatus.BAD_REQUEST, message: 'Malformed identifier' },
  P2025: { status: HttpStatus.NOT_FOUND, message: 'Resource not found' },
  ...Object.fromEntries(
    DATABASE_UNREACHABLE_CODES.map((code) => [
      code,
      { status: HttpStatus.SERVICE_UNAVAILABLE, message: 'Service temporarily unavailable' },
    ]),
  ),
};

const CLIENT_INPUT_PG_CODES = new Set(['22P02', '22003', '22007', '22008', '22021']);

export function resolvePrismaError(error: unknown): MappedPrismaError | undefined {
  if (error instanceof Prisma.PrismaClientValidationError) return INVALID_INPUT;
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return undefined;
  if (error.code === 'P2010') {
    const pgCode = error.meta?.code;
    return typeof pgCode === 'string' && CLIENT_INPUT_PG_CODES.has(pgCode) ? INVALID_INPUT : undefined;
  }
  return CODE_STATUS[error.code];
}

@Catch(Prisma.PrismaClientKnownRequestError, Prisma.PrismaClientValidationError)
export class PrismaKnownRequestExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(PrismaKnownRequestExceptionFilter.name);

  catch(exception: Prisma.PrismaClientKnownRequestError | Prisma.PrismaClientValidationError, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const resolved = resolvePrismaError(exception);
    const mapped = resolved ?? UNMAPPED;
    if (!resolved) {
      // A rethrow leaves Nest and is answered by Express as an HTML page, so the 500 is answered here.
      this.logger.error(
        `Prisma error on ${request.method} ${request.url}: ${getErrorMessage(exception)}`,
        exception.stack,
      );
    } else {
      const detail =
        exception instanceof Prisma.PrismaClientKnownRequestError
          ? `${exception.code}: ${JSON.stringify(exception.meta ?? {})}`
          : exception.name;
      // Offending model/column stays server-side only, never echoed to the client.
      this.logger.warn(`Prisma ${detail} on ${request.method} ${request.url} → ${mapped.status}`);
    }

    response.status(mapped.status).json({
      statusCode: mapped.status,
      timestamp: new Date().toISOString(),
      path: request.url,
      message: mapped.message,
    });
  }
}
