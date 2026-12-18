import {
  ArgumentsHost,
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { RequestValidationError } from '@ts-rest/nest';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { HttpExceptionFilter } from '../http-exception.filter';

function host(url = '/api/v1/servers/device-1/provision') {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const argsHost = {
    switchToHttp: () => ({
      getResponse: () => ({ status }),
      getRequest: () => ({ url, method: 'PATCH' }),
    }),
  } as unknown as ArgumentsHost;
  return { argsHost, status, json };
}

function zodError(schema: z.ZodTypeAny, input: unknown): z.ZodError {
  const result = schema.safeParse(input);
  if (result.success) throw new Error('expected a validation failure');
  return result.error;
}

const bodySchema = z.object({
  diskLayouts: z.array(z.string()).min(1, 'At least one disk layout is required'),
  deploymentName: z.string().min(1, 'Name is required'),
});
const paramsSchema = z.object({ deviceId: z.string().uuid('Must be a UUID') });

describe('HttpExceptionFilter', () => {
  const filter = new HttpExceptionFilter();

  it('names each failing body field of a request validation error', () => {
    const { argsHost, status, json } = host();
    const body = zodError(bodySchema, { diskLayouts: [], deploymentName: '' });

    filter.catch(new RequestValidationError(null, null, null, body), argsHost);

    expect(status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        path: '/api/v1/servers/device-1/provision',
        message:
          'Request validation failed: body.diskLayouts: At least one disk layout is required; body.deploymentName: Name is required',
      }),
    );
  });

  it('answers a request validation error in the shape of every other error, without the ts-rest results', () => {
    const { argsHost, json } = host();
    const body = zodError(bodySchema, { diskLayouts: ['a'], deploymentName: '' });

    filter.catch(new RequestValidationError(null, null, null, body), argsHost);

    expect(json).toHaveBeenCalledWith({
      statusCode: 400,
      timestamp: expect.any(String),
      path: '/api/v1/servers/device-1/provision',
      message: 'Request validation failed: body.deploymentName: Name is required',
      error: 'Bad Request',
    });
  });

  it('names the error of a bare unauthorized exception', () => {
    const { argsHost, status, json } = host('/api/v1/regions');

    filter.catch(new UnauthorizedException(), argsHost);

    expect(status).toHaveBeenCalledWith(401);
    expect(json).toHaveBeenCalledWith({
      statusCode: 401,
      timestamp: expect.any(String),
      path: '/api/v1/regions',
      message: 'Unauthorized',
      error: 'Unauthorized',
    });
  });

  it('names the error of a structured body after its status and keeps an explicit one', () => {
    const named = host('/api/v1/regions');
    const explicit = host('/api/v1/regions');

    filter.catch(new HttpException({ message: 'Slow down' }, HttpStatus.TOO_MANY_REQUESTS), named.argsHost);
    filter.catch(new ConflictException({ message: 'Zone already attached', error: 'ZoneAttached' }), explicit.argsHost);

    expect(named.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Too Many Requests' }));
    expect(explicit.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'ZoneAttached' }));
  });

  it('prefixes path parameter issues with params', () => {
    const { argsHost, json } = host();
    const params = zodError(paramsSchema, { deviceId: 'nope' });

    filter.catch(new RequestValidationError(params, null, null, null), argsHost);

    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Request validation failed: params.deviceId: Must be a UUID' }),
    );
  });

  it('keeps the message and error of other http exceptions', () => {
    const { argsHost, json } = host();

    filter.catch(new BadRequestException('Device has an active deployment'), argsHost);

    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, message: 'Device has an active deployment', error: 'Bad Request' }),
    );
  });

  it('serializes a plain exception with status, path and message', () => {
    const { argsHost, status, json } = host('/api/v1/regions');

    filter.catch(new NotFoundException('Region not found'), argsHost);

    expect(status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 404, path: '/api/v1/regions', message: 'Region not found' }),
    );
  });

  it('forwards structured detail fields and keeps the exception status authoritative', () => {
    const { argsHost, status, json } = host('/api/v1/regions');

    filter.catch(
      new ConflictException({ statusCode: 500, message: 'Zone already attached', colocationId: 'c-1', facility: null }),
      argsHost,
    );

    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 409,
        message: 'Zone already attached',
        colocationId: 'c-1',
        facility: null,
      }),
    );
  });

  it('drops the cause key from structured bodies while keeping other detail fields', () => {
    const { argsHost, json } = host('/api/v1/regions');

    filter.catch(
      new ConflictException({
        message: 'Zone already attached',
        detail: 'disk layout locked',
        cause: { internal: 'detail' },
      }),
      argsHost,
    );

    const body = json.mock.calls[0][0] as Record<string, unknown>;
    expect(body).toMatchObject({ statusCode: 409, message: 'Zone already attached', detail: 'disk layout locked' });
    expect(body.cause).toBeUndefined();
  });
});
