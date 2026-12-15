import { CloudInitPayloadError } from './cloud-init-payload.js';
import { HTTPSLayerConfigError } from './https-layer.service.js';

// Deterministic payload errors that can never succeed on retry; converted to NonRetryableSagaError so the runner fails fast instead of burning retries plus a destructive re-partition/reboot cycle.
export function isPermanentDeployError(e: unknown): boolean {
  return e instanceof CloudInitPayloadError || e instanceof HTTPSLayerConfigError;
}

// Only ValueError-equivalents downgrade to `roce.enabled=false`; TypeError/ReferenceError/SyntaxError must propagate.
export function isValueError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e instanceof TypeError) return false;
  if (e instanceof ReferenceError) return false;
  if (e instanceof SyntaxError) return false;
  return true;
}
