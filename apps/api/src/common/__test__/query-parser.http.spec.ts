import { Controller, Get, Query } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { useExtendedQueryParser } from '../query-parser';

@Controller('echo')
class EchoController {
  @Get()
  echo(@Query() query: Record<string, unknown>) {
    return query;
  }
}

describe('useExtendedQueryParser (HTTP)', () => {
  let app: NestExpressApplication;

  async function createApp(configure: (app: NestExpressApplication) => void) {
    const moduleRef = await Test.createTestingModule({ controllers: [EchoController] }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configure(app);
    await app.listen(0, '127.0.0.1');
    return request(app.getHttpServer());
  }

  afterEach(async () => {
    await app.close();
  });

  it('parses the ts-rest array form into an array', async () => {
    const response = await createApp(useExtendedQueryParser).then((agent) => agent.get('/echo?tagId[0]=a&tagId[1]=b'));

    expect(response.body).toEqual({ tagId: ['a', 'b'] });
  });

  it('keeps repeated keys as an array', async () => {
    const response = await createApp(useExtendedQueryParser).then((agent) => agent.get('/echo?tagId=a&tagId=b'));

    expect(response.body).toEqual({ tagId: ['a', 'b'] });
  });

  it('is what turns the literal bracket keys of the default parser into arrays', async () => {
    const response = await createApp(() => undefined).then((agent) => agent.get('/echo?tagId[0]=a&tagId[1]=b'));

    expect(response.body).toEqual({ 'tagId[0]': 'a', 'tagId[1]': 'b' });
  });
});
