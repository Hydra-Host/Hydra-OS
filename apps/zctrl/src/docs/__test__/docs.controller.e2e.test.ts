import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ContextLogger } from '../../logger/logger.service.js';
import { DocsController } from '../docs.controller.js';
import { DocsService } from '../docs.service.js';

interface DocsFlags {
  defaultFormat: 'swagger' | 'redoc';
  apiSpec?: boolean;
  swagger: boolean;
  redoc: boolean;
}

// A real Fastify reply: Nest sets status 200 before the handler runs, and
// reply.redirect() without a code keeps it, which a recording mock cannot show.
describe('DocsController /docs redirect (e2e)', () => {
  let app: NestFastifyApplication | undefined;

  async function boot(flags: DocsFlags): Promise<NestFastifyApplication> {
    const moduleRef = await Test.createTestingModule({
      controllers: [DocsController],
      providers: [
        {
          provide: DocsService,
          useValue: {
            getSpecDict: vi.fn(() => ({ openapi: '3.0.0' })),
            getDefaultDocsFormat: vi.fn(() => flags.defaultFormat),
            isApiSpecEnabled: vi.fn(() => flags.apiSpec ?? false),
            isSwaggerEnabled: vi.fn(() => flags.swagger),
            isRedocEnabled: vi.fn(() => flags.redoc),
          },
        },
        { provide: ContextLogger, useValue: { error: vi.fn(async () => {}) } },
      ],
    }).compile();
    const created = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await created.init();
    await created.getHttpAdapter().getInstance().ready();
    app = created;
    return created;
  }

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it.each([
    { flags: { defaultFormat: 'redoc', swagger: true, redoc: true }, location: '/docs/redoc' },
    { flags: { defaultFormat: 'swagger', swagger: true, redoc: true }, location: '/docs/swagger' },
    { flags: { defaultFormat: 'redoc', swagger: true, redoc: false }, location: '/docs/swagger' },
    { flags: { defaultFormat: 'swagger', swagger: false, redoc: true }, location: '/docs/redoc' },
  ] satisfies { flags: DocsFlags; location: string }[])(
    'answers 302 to $location for $flags',
    async ({ flags, location }) => {
      const server = await boot(flags);
      const res = await server.inject({ method: 'GET', url: '/docs' });
      expect(res.statusCode).toBe(302);
      expect(res.headers['location']).toBe(location);
    },
  );

  it('answers 404 when neither docs UI is enabled', async () => {
    const server = await boot({ defaultFormat: 'redoc', swagger: false, redoc: false });
    const res = await server.inject({ method: 'GET', url: '/docs' });
    expect(res.statusCode).toBe(404);
  });

  it('answers 404 on /apispec.json when disabled and 200 when enabled', async () => {
    const disabled = await boot({ defaultFormat: 'redoc', apiSpec: false, swagger: false, redoc: false });
    expect((await disabled.inject({ method: 'GET', url: '/apispec.json' })).statusCode).toBe(404);
    await disabled.close();
    app = undefined;

    const enabled = await boot({ defaultFormat: 'redoc', apiSpec: true, swagger: true, redoc: true });
    const res = await enabled.inject({ method: 'GET', url: '/apispec.json' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ openapi: '3.0.0' });
  });
});
