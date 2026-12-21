import { API_PREFIX } from '@repo/api-client';
import express from 'express';

const DEVICE_MODEL_IMAGE_BODY_LIMIT = '16mb';

// Matches plugin device-model image uploads (after path-alias rewrite) so 12 MB base64 payloads bypass the 1 MB cap.
const PLUGIN_DEVICE_MODEL_IMAGE_UPLOAD_PATH = new RegExp(`^${API_PREFIX}/plugins/[^/]+/device-models/[^/]+/image/?$`);

const parseDeviceModelImageJson = express.json({
  limit: DEVICE_MODEL_IMAGE_BODY_LIMIT,
});

export function deviceModelImageBodyParser(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void {
  if (req.method === 'POST' && PLUGIN_DEVICE_MODEL_IMAGE_UPLOAD_PATH.test(req.path)) {
    parseDeviceModelImageJson(req, res, next);
    return;
  }
  next();
}
