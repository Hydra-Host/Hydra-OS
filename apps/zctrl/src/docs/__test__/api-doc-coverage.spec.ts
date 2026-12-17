import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isRecord } from '@repo/utils';

import { AppModule } from '../../app.module.js';
import { buildOpenApiSpec, type OpenApiSpec } from '../api-doc.js';

const DOCS_ROUTES = ['get /apispec.json', 'get /docs', 'get /docs/swagger', 'get /docs/redoc'];

function joinPath(prefix: unknown, path: unknown): string {
  const parts = [prefix, path].flatMap((p) => (typeof p === 'string' ? p.split('/') : [])).filter((s) => s !== '');
  return `/${parts.join('/')}`;
}

function normalize(path: string): string {
  return path
    .replace(/\{[^}]+\}/g, '{}')
    .replace(/:[^/]+/g, '{}')
    .replace(/\*/g, '{}');
}

describe('zctrl OpenAPI document covers the mounted HTTP routes', () => {
  let routes: string[] = [];
  let spec: OpenApiSpec = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const found = new Set<string>();
    for (const mod of moduleRef.get(ModulesContainer).values()) {
      for (const wrapper of mod.controllers.values()) {
        const ctrl = wrapper.metatype;
        if (typeof ctrl !== 'function') continue;
        const prefix: unknown = Reflect.getMetadata(PATH_METADATA, ctrl);
        for (const name of Object.getOwnPropertyNames(ctrl.prototype)) {
          const handler: unknown = Reflect.get(ctrl.prototype, name);
          if (typeof handler !== 'function') continue;
          const method: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
          if (typeof method !== 'number') continue;
          const path: unknown = Reflect.getMetadata(PATH_METADATA, handler);
          found.add(`${RequestMethod[method].toLowerCase()} ${normalize(joinPath(prefix, path))}`);
        }
      }
    }
    routes = [...found].sort();
    await moduleRef.close();

    spec = buildOpenApiSpec({
      title: 'Hydra OS Zone Controller API',
      version: 'test',
      info: {},
      servers: [],
      securitySchemes: null,
      security: null,
    });
  });

  afterAll(() => {
    routes = [];
  });

  function documented(): string[] {
    const paths = isRecord(spec['paths']) ? spec['paths'] : {};
    const out: string[] = [];
    for (const [path, ops] of Object.entries(paths)) {
      if (!isRecord(ops)) continue;
      for (const method of Object.keys(ops)) out.push(`${method} ${normalize(path)}`);
    }
    return out.sort();
  }

  it('documents every mounted route except the docs routes themselves', () => {
    expect(routes.length).toBeGreaterThan(DOCS_ROUTES.length);
    expect(documented()).toEqual(routes.filter((r) => !DOCS_ROUTES.includes(r)));
  });

  it('tags each operation from its path prefix, never the Other fallback', () => {
    const paths = isRecord(spec['paths']) ? spec['paths'] : {};
    const tagOf = (path: string, method: string): unknown => {
      const ops = paths[path];
      const op = isRecord(ops) ? ops[method] : undefined;
      return isRecord(op) ? op['tags'] : undefined;
    };
    expect(tagOf('/api/chain', 'post')).toEqual(['iPXE Network Boot']);
    expect(tagOf('/api/monitoring/ping', 'post')).toEqual(['Infrastructure Monitoring']);
    expect(tagOf('/api/discovery', 'get')).toEqual(['Downloads']);
    for (const [path, ops] of Object.entries(paths)) {
      if (!isRecord(ops)) continue;
      for (const method of Object.keys(ops)) {
        expect(tagOf(path, method), `${method} ${path}`).not.toEqual(['Other']);
      }
    }
  });

  it('publishes the endpoints Zod models under components.schemas', () => {
    const components = isRecord(spec['components']) ? spec['components'] : {};
    const schemas = isRecord(components['schemas']) ? components['schemas'] : {};
    expect(Object.keys(schemas)).toEqual(
      expect.arrayContaining(['IpxeChainForm', 'PingRequest', 'PingResponse', 'ZoneControllerStatusResponse']),
    );
  });
});
