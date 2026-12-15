import type { INestApplication } from '@nestjs/common';
import express, { type Request, type Response } from 'express';
import { dump } from 'js-yaml';
import { dirname } from 'path';
import { PrismaClient } from 'src/prisma/prisma.client';
import { BRAND_NAME } from './branding';
import { getRedocHtml, getSwaggerUiHtml, getSwaggerUiInitScript } from './docs-html';
import { API_DOCS_PATHS } from './docs-paths';
import { generateApiDocument } from './openapi';

const SWAGGER_UI_ASSETS_DIR = dirname(require.resolve('swagger-ui-dist/package.json'));

interface SpecRenderings {
  json: () => string;
  yaml: () => string;
  initScript: () => string;
}

function once<T>(build: () => T): () => T {
  let built: { value: T } | undefined;
  return () => (built ??= { value: build() }).value;
}

function send(res: Response, type: string, body: string): void {
  res.type(type);
  res.send(body);
}

// `/api/swagger` sits beside its asset directory and `/api/swagger/` sits in it, so each gets its own relative base.
function mountSwaggerUi(app: INestApplication, path: string, title: string, spec: SpecRenderings): void {
  const httpAdapter = app.getHttpAdapter();
  const pageBeside = getSwaggerUiHtml(title, `./${path.slice(path.lastIndexOf('/') + 1)}/`);
  const pageInside = getSwaggerUiHtml(title, './');

  httpAdapter.get(path, (req: Request, res: Response) =>
    send(res, 'text/html', req.path.endsWith('/') ? pageInside : pageBeside),
  );
  httpAdapter.get(`${path}/index.html`, (_req: Request, res: Response) => send(res, 'text/html', pageInside));
  httpAdapter.get(`${path}/swagger-ui-init.js`, (_req: Request, res: Response) =>
    send(res, 'application/javascript', spec.initScript()),
  );
  httpAdapter.get(`${path}-json`, (_req: Request, res: Response) => send(res, 'application/json', spec.json()));
  httpAdapter.get(`${path}-yaml`, (_req: Request, res: Response) => send(res, 'text/yaml', spec.yaml()));
  app.use(path, express.static(SWAGGER_UI_ASSETS_DIR, { index: false, redirect: false }));
}

export async function registerApiDocs(app: INestApplication): Promise<void> {
  const prisma = app.get(PrismaClient);
  const v1Doc = await generateApiDocument(prisma, ['public']);
  const json = once(() => JSON.stringify(v1Doc));
  const spec: SpecRenderings = {
    json,
    yaml: once(() => dump(v1Doc, { skipInvalid: true, noRefs: true })),
    initScript: once(() => getSwaggerUiInitScript(json())),
  };

  mountSwaggerUi(app, API_DOCS_PATHS.swaggerV1, `${BRAND_NAME} API v1`, spec);
  mountSwaggerUi(app, API_DOCS_PATHS.swagger, `${BRAND_NAME} API Documentation`, spec);

  const httpAdapter = app.getHttpAdapter();
  const specUrl = `${API_DOCS_PATHS.swaggerV1}-json`;
  httpAdapter.get(API_DOCS_PATHS.redocV1, (_req: Request, res: Response) =>
    send(res, 'text/html', getRedocHtml(specUrl)),
  );
  httpAdapter.get(API_DOCS_PATHS.redoc, (_req: Request, res: Response) =>
    send(res, 'text/html', getRedocHtml(specUrl)),
  );
}
