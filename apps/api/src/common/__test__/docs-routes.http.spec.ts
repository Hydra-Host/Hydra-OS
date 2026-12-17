// Proves that each route of API_DOCS_ROUTES answers on a real Nest app after registerApiDocs, that paths next to
// them do not, and that each Swagger page finds its assets, its document and its settings.
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { load } from 'js-yaml';
import { PrismaClient } from 'src/prisma/prisma.client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { API_DOCS_PATHS, API_DOCS_ROUTES } from '../docs-paths';
import { registerApiDocs } from '../docs-setup';

const DOCUMENT = {
  openapi: '3.0.0',
  info: { title: 't', version: '1' },
  paths: { '/api/v1/things': { get: { summary: 'List </script> things', responses: { '200': { description: 'ok' } } } } },
};

vi.mock('../openapi', () => ({
  generateApiDocument: vi.fn(async () => DOCUMENT),
}));

@Module({ providers: [{ provide: PrismaClient, useValue: {} }] })
class DocsTestModule {}

const SWAGGER_PATHS = [API_DOCS_PATHS.swaggerV1, API_DOCS_PATHS.swagger];

function concrete(path: string): string {
  return path.replace('{*path}', 'swagger-ui.css');
}

function assetUrls(html: string, pageUrl: string): string[] {
  const references = [...html.matchAll(/(?:href|src)=["']([^"']+)["']/g)].map((match) => match[1]);
  return references.map((reference) => new URL(reference, `http://hub.test${pageUrl}`).pathname);
}

describe('API docs routes on a real app', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await NestFactory.create<NestExpressApplication>(DocsTestModule, { logger: false });
    await registerApiDocs(app);
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app.close();
  });

  it.each(API_DOCS_ROUTES.map(({ method, path }) => [method, path]))('answers %s %s', async (_method, path) => {
    const response = await request(app.getHttpServer()).get(concrete(path));

    expect(response.status).toBe(200);
  });

  it.each(['/api/v1/swagger-xml', '/api/v1/redoc/page', '/api/v1/redoc-json'])(
    'answers 404 for %s, which no docs route takes',
    async (path) => {
      expect((await request(app.getHttpServer()).get(path)).status).toBe(404);
    },
  );

  it.each(SWAGGER_PATHS.flatMap((path) => [path, `${path}/`, `${path}/index.html`, `${path}?tab=1`, `${path}/?tab=1`]))(
    'serves at %s a page whose every asset answers',
    async (pageUrl) => {
      const page = await request(app.getHttpServer()).get(pageUrl);

      expect(page.status).toBe(200);
      expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
      const assets = assetUrls(page.text, pageUrl);
      expect(assets.map((asset) => asset.split('/').pop())).toEqual(
        expect.arrayContaining([
          'swagger-ui.css',
          'swagger-ui-bundle.js',
          'swagger-ui-standalone-preset.js',
          'swagger-ui-init.js',
        ]),
      );
      for (const asset of assets) {
        expect([asset, (await request(app.getHttpServer()).get(asset)).status]).toEqual([asset, 200]);
      }
    },
  );

  it.each([
    [API_DOCS_PATHS.swaggerV1, 'API v1'],
    [API_DOCS_PATHS.swagger, 'API Documentation'],
  ])('titles the page at %s with "%s" and hides the document URL box', async (path, title) => {
    const page = await request(app.getHttpServer()).get(path);

    expect(page.text).toMatch(new RegExp(`<title>[^<]* ${title}</title>`));
    expect(page.text).toContain('.swagger-ui .topbar .download-url-wrapper { display: none }');
  });

  it.each(SWAGGER_PATHS)('serves the init script of %s with the document and the UI settings', async (path) => {
    const script = await request(app.getHttpServer()).get(`${path}/swagger-ui-init.js`);

    expect(script.headers['content-type']).toBe('application/javascript; charset=utf-8');
    expect(script.text).toContain('List </script> things');
    expect(script.text).toMatch(/"?tagsSorter"?: ["']alpha["']/);
    expect(script.text).toMatch(/"?operationsSorter"?: ["']alpha["']/);
    expect(script.text).toMatch(/"?persistAuthorization"?: false/);
    expect(script.text).toContain('SwaggerUIBundle.presets.apis');
    expect(script.text).toContain('SwaggerUIStandalonePreset');
  });

  it.each(SWAGGER_PATHS)('serves the document of %s as JSON and as YAML', async (path) => {
    const json = await request(app.getHttpServer()).get(`${path}-json`);
    const yaml = await request(app.getHttpServer()).get(`${path}-yaml`);

    expect(json.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(json.text).toBe(JSON.stringify(DOCUMENT));
    expect(yaml.headers['content-type']).toBe('text/yaml; charset=utf-8');
    expect(load(yaml.text)).toEqual(DOCUMENT);
  });

  it.each([API_DOCS_PATHS.redocV1, API_DOCS_PATHS.redoc])('serves at %s a ReDoc page of the v1 document', async (path) => {
    const page = await request(app.getHttpServer()).get(path);

    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.text).toContain(`'${API_DOCS_PATHS.swaggerV1}-json'`);
  });
});
