import { rethrowAuthError } from '@repo/auth';
import { toNodeHandler } from 'better-auth/node';
import type { NextFunction, Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { libraryRoutesOnRequestPath } from './auth-request-path';

type AuthWebHandler = (webRequest: Request) => Promise<Response>;
type NodeAuthHandler = (req: ExpressRequest, res: ExpressResponse, next: NextFunction) => Promise<void>;

// gives the library a request only when it will route on the path that express matched
export function toPathBoundNodeHandler(handle: AuthWebHandler) {
  return (req: ExpressRequest, res: ExpressResponse): Promise<void> => {
    const handler: NodeAuthHandler = toNodeHandler(async (webRequest) =>
      libraryRoutesOnRequestPath(webRequest.url, req.url) ? handle(webRequest) : new Response(null, { status: 404 }),
    );
    return handler(req, res, rethrowAuthError);
  };
}
