import {
  DynamicModule,
  HttpException,
  Inject,
  InternalServerErrorException,
  Logger,
  MiddlewareConsumer,
  Module,
  NestModule,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { hasErrnoCode, isRecord } from '@repo/utils';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { statSync } from 'fs';
import type { ServerResponse } from 'http';
import { join } from 'path';
import { getErrorMessage } from './error-utils';

const SPA_DIST_PATH = Symbol('SPA_DIST_PATH');

const HASHED_ASSET_CACHE = 'public, max-age=31536000, immutable';
// index.html names the build's hashed entry, so browsers and proxies must revalidate it on every load.
const REVALIDATE_CACHE = 'no-cache';

// setHeaders runs before send's own Cache-Control default, which skips a header that is already set.
function cacheControl(value: string) {
  return (res: ServerResponse) => {
    res.setHeader('Cache-Control', value);
  };
}

// During a rolling deploy one build's index.html can name an asset only the other build has. Until a
// file is actually served, an /assets/* response must not be cached, or the 404 outlives the rollout.
function noStoreUntilServed(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

function pathnameOf(req: Request): string {
  const query = req.originalUrl.indexOf('?');
  return query >= 0 ? req.originalUrl.slice(0, query) : req.originalUrl;
}

function isApiPath(req: Request): boolean {
  return /^\/api(?:\/|$)/i.test(pathnameOf(req));
}

function isAssetPath(req: Request): boolean {
  return /^\/assets(?:\/|$)/i.test(pathnameOf(req));
}

function isApiOrAssetPath(req: Request): boolean {
  return isApiPath(req) || isAssetPath(req);
}

// Nest's default handler answers an http-errors object with its own status and message, so a 5xx must not carry one.
function hasServerErrorStatus(error: unknown): boolean {
  return isRecord(error) && typeof error.statusCode === 'number' && error.statusCode >= 500;
}

const logger = new Logger('SpaStaticModule');

function mountSpa(app: Express, distPath: string): void {
  const indexFile = join(distPath, 'index.html');

  // A miss under /assets is a real 404: index.html in its place fails the module load as text/html.
  app.use(
    '/assets',
    express.static(join(distPath, 'assets'), {
      fallthrough: false,
      index: false,
      redirect: false,
      setHeaders: cacheControl(HASHED_ASSET_CACHE),
    }),
  );
  app.use(express.static(distPath, { fallthrough: true, setHeaders: cacheControl(REVALIDATE_CACHE) }));

  app.get('{*any}', (req: Request, res: Response, next: NextFunction) => {
    if (isApiOrAssetPath(req)) return next();
    // A build with no index.html throws here, and the error handler below answers that as a 404.
    statSync(indexFile);
    res.setHeader('Cache-Control', REVALIDATE_CACHE);
    res.sendFile(indexFile, (error) => {
      if (!error) return;
      const notFound = new NotFoundException(error.message);
      res.status(notFound.getStatus()).send(notFound.getResponse());
    });
  });

  // An asset-path error answers as that path's 404; an API-path error goes on to Nest's handler with its own status.
  app.use((error: unknown, req: Request, _res: Response, next: NextFunction) => {
    if (isAssetPath(req)) return next(new NotFoundException(`Cannot ${req.method} ${req.originalUrl}`));
    if (isApiPath(req)) {
      if (error instanceof HttpException || !hasServerErrorStatus(error)) return next(error);
      logger.error(getErrorMessage(error), error instanceof Error ? error.stack : undefined);
      return next(new InternalServerErrorException());
    }
    if (error instanceof HttpException) return next(error);
    const message = getErrorMessage(error);
    if (message.includes('ENOENT')) return next(new NotFoundException(message));
    if (hasErrnoCode(error) && error.code === 'ENOENT') return next(new NotFoundException(`ENOENT: ${message}`));
    next(error);
  });
}

/** Serves a Vite SPA build: hashed /assets/* as immutable, everything else revalidated, client routes as index.html. */
@Module({})
export class SpaStaticModule implements NestModule, OnModuleInit {
  static forRoot(distPath: string): DynamicModule {
    return {
      module: SpaStaticModule,
      providers: [{ provide: SPA_DIST_PATH, useValue: distPath }],
    };
  }

  constructor(
    @Inject(SPA_DIST_PATH) private readonly distPath: string,
    private readonly httpAdapterHost: HttpAdapterHost,
  ) {}

  configure(consumer: MiddlewareConsumer) {
    consumer.apply(noStoreUntilServed).forRoutes('assets/{*path}');
  }

  // Module init runs after Nest maps the controllers and before it adds its 404 handler: the SPA takes what no route owns.
  onModuleInit() {
    mountSpa(this.httpAdapterHost.httpAdapter.getInstance<Express>(), this.distPath);
  }
}
