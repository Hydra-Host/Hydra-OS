import { ArgumentsHost, HttpStatus, Logger } from '@nestjs/common';
import { DATABASE_UNREACHABLE_CODES, Prisma } from '@repo/database';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrismaKnownRequestExceptionFilter } from '../prisma-known-request-exception.filter';

function host(url = '/api/v1/tags') {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const argsHost = {
    switchToHttp: () => ({
      getResponse: () => ({ status }),
      getRequest: () => ({ url, method: 'POST' }),
    }),
  } as unknown as ArgumentsHost;
  return { argsHost, status, json };
}

const err = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError('db error', { code, clientVersion: 'test', meta });

describe('PrismaKnownRequestExceptionFilter', () => {
  const filter = new PrismaKnownRequestExceptionFilter();

  it('maps a unique-constraint violation (P2002) to 409', () => {
    const { argsHost, status, json } = host();
    filter.catch(err('P2002', { target: ['organizationId', 'slug'] }), argsHost);
    expect(status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, message: 'Resource already exists' }));
  });

  it('maps a foreign-key violation (P2003) to 409', () => {
    const { argsHost, status } = host();
    filter.catch(err('P2003'), argsHost);
    expect(status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
  });

  it('maps a missing-record violation (P2025) to 404', () => {
    const { argsHost, status } = host();
    filter.catch(err('P2025'), argsHost);
    expect(status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
  });

  it('maps a numeric-out-of-range violation (P2020) to 400', () => {
    const { argsHost, status, json } = host();
    filter.catch(err('P2020'), argsHost);
    expect(status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, message: 'A value is out of the allowed range' }),
    );
  });

  it('never leaks the offending column/model to the client', () => {
    const { argsHost, json } = host();
    filter.catch(err('P2002', { target: ['organizationId', 'slug'] }), argsHost);
    expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('slug');
  });

  it('logs the code + meta server-side for diagnosis (never in the client body)', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { argsHost } = host();
    filter.catch(err('P2002', { target: ['organizationId', 'slug'] }), argsHost);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain('P2002');
    expect(warn.mock.calls[0][0]).toContain('slug');
    warn.mockRestore();
  });

  it('maps a malformed identifier (P2023) to 400', () => {
    const { argsHost, status, json } = host();
    filter.catch(err('P2023'), argsHost);
    expect(status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: 'Malformed identifier' }));
  });

  it('maps a value-too-long violation (P2000) to 400', () => {
    const { argsHost, status, json } = host();
    filter.catch(err('P2000', { column_name: 'slug' }), argsHost);
    expect(status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, message: 'A value is too long for its field' }),
    );
  });

  it.each(['22P02', '22003', '22007', '22008', '22021'])(
    'maps a raw-query client-input failure (P2010 %s) to 400',
    (pg) => {
      const { argsHost, status, json } = host();
      filter.catch(err('P2010', { code: pg }), argsHost);
      expect(status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 400, message: 'Invalid request parameters' }),
      );
    },
  );

  it('answers a raw-query failure (P2010) that is not a client-input error as a generic 500', () => {
    for (const meta of [{ code: '40001' }, undefined]) {
      const { argsHost, status, json } = host();
      expect(() => filter.catch(err('P2010', meta), argsHost)).not.toThrow();
      expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 500, message: 'Internal server error' }));
    }
  });

  it('maps a prisma validation error to 400', () => {
    const { argsHost, status, json } = host();
    filter.catch(new Prisma.PrismaClientValidationError('bad arg', { clientVersion: 'test' }), argsHost);
    expect(status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, message: 'Invalid request parameters' }),
    );
  });

  it('logs only the validation error name, never its message', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { argsHost } = host();
    filter.catch(
      new Prisma.PrismaClientValidationError('Argument `where` needs field `id`. Got: foo-field', {
        clientVersion: 'test',
      }),
      argsHost,
    );
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain('PrismaClientValidationError');
    expect(warn.mock.calls[0][0]).not.toContain('foo-field');
    warn.mockRestore();
  });

  it('answers codes it does not map as a generic 500 and logs them, never as a misleading 4xx', () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { argsHost, status, json } = host();
    expect(() => filter.catch(err('P2028'), argsHost)).not.toThrow();
    expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 500, message: 'Internal server error' }));
    expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('db error');
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  describe('database unreachable', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each(DATABASE_UNREACHABLE_CODES)('answers 503 for %s: an outage, not a defect', (code) => {
      const { argsHost, status, json } = host();
      filter.catch(err(code), argsHost);
      expect(status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 503, message: 'Service temporarily unavailable' }),
      );
    });

    it('keeps the database host out of the 503 body', () => {
      const { argsHost, json } = host();
      filter.catch(
        err('P1001', {
          driverAdapterError: { cause: { kind: 'DatabaseNotReachable', host: 'db.internal.example', port: 5432 } },
        }),
        argsHost,
      );
      expect(JSON.stringify(json.mock.calls[0][0])).not.toContain('db.internal.example');
    });

    it('logs an unreachable database at warn, never at error', () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const { argsHost } = host();
      filter.catch(err('P1001'), argsHost);
      expect(warn).toHaveBeenCalledOnce();
      expect(error).not.toHaveBeenCalled();
    });

    it('still answers a TLS failure (P1011) as a 500: configuration, not a blip', () => {
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const { argsHost, status } = host();
      filter.catch(err('P1011'), argsHost);
      expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    });
  });
});
