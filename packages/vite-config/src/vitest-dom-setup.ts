import { FRONTEND_ASYNC_UTIL_TIMEOUT_MS } from './vitest.js';

// a node spec of a mixed project loads this file too, and gets nothing from it
if ('document' in globalThis) {
  const { configure } = await import('@testing-library/dom');
  configure({ asyncUtilTimeout: FRONTEND_ASYNC_UTIL_TIMEOUT_MS });
}
